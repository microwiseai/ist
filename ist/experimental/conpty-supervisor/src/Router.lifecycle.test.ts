/**
 * W-A A3 lifecycle — single instance, exit codes, shutdown{scope}, idle exit. Real unix sockets and
 * real in-process hosts (PipeServer + Supervisor(bash)), like Router.integration.test.ts.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { Supervisor } from './Supervisor.js'
import { PipeServer } from './pipe-server.js'
import { PipeClient } from './pipe-client.js'
import { Router } from './Router.js'
import { SessionRegistry, FileRegistryStore } from './SessionRegistry.js'
import { EXIT_CODES, acquireLock, idleMsFromEnv, releaseLock, watchdogLockPath } from './lifecycle.js'
import type { IPtyModule } from './pty-types.js'

const require = createRequire(import.meta.url)
const nodePty = require('node-pty') as IPtyModule

const uniq = (tag: string) => path.join(os.tmpdir(), `ist-${tag}-${process.pid}-${Math.random().toString(36).slice(2)}.sock`)
const hosts: PipeServer[] = []
const routers: Router[] = []
const clients: PipeClient[] = []
const files: string[] = []
const hostPipes = new Map<string, string>()
const hostPipeFor = (name: string) => hostPipes.get(name) ?? (hostPipes.set(name, uniq(`sess-${name}`)), hostPipes.get(name)!)

async function spawnHost(_name: string, pipe: string): Promise<{ hostPid: number }> {
  const sup = new Supervisor({ ptyModule: nodePty, platform: 'linux', defaultShell: 'bash' })
  const server = new PipeServer({ path: pipe, supervisor: sup })
  await server.listen()
  hosts.push(server)
  return { hostPid: 40000 + hosts.length }
}

function makeRouter(o: Partial<ConstructorParameters<typeof Router>[0]> & { path: string; registryFile: string }) {
  const exits: number[] = []
  const r = new Router({
    registry: new SessionRegistry(new FileRegistryStore(o.registryFile)),
    hostPipeFor,
    spawnHost,
    onExit: (c) => exits.push(c),
    ...o,
  })
  routers.push(r)
  return { r, exits }
}
async function client(p: string) {
  const c = new PipeClient({ path: p })
  await c.connect()
  clients.push(c)
  return c
}
const tmpFile = (tag: string) => {
  const f = path.join(os.tmpdir(), `ist-${tag}-${process.pid}-${Math.random().toString(36).slice(2)}.json`)
  files.push(f)
  return f
}

afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  for (const r of routers.splice(0)) await r.close({ keepHosts: false }).catch(() => {})
  for (const h of hosts.splice(0)) await h.close().catch(() => {})
  for (const f of files.splice(0)) fs.rmSync(f, { force: true })
  for (const p of hostPipes.values()) fs.rmSync(p, { force: true })
  hostPipes.clear()
})

describe('Router lifecycle (W-A A3)', () => {
  it('a second router on a live pipe fails with EADDRINUSE and does not steal it (posix)', async () => {
    const p = uniq('ctl')
    const { r } = makeRouter({ path: p, registryFile: tmpFile('reg') })
    await r.listen()
    const { r: r2 } = makeRouter({ path: p, registryFile: tmpFile('reg') })
    await expect(r2.listen()).rejects.toMatchObject({ code: 'EADDRINUSE' })
    expect(await (await client(p)).ping()).toBe('pong') // the first one still serves
  })

  it('a stale socket file (nobody listening) is reclaimed', async () => {
    const p = uniq('ctl')
    fs.writeFileSync(p, '')
    const { r } = makeRouter({ path: p, registryFile: tmpFile('reg') })
    await r.listen()
    expect(await (await client(p)).ping()).toBe('pong')
  })

  it("hello advertises 'shutdown.scope'", async () => {
    const p = uniq('ctl')
    const { r } = makeRouter({ path: p, registryFile: tmpFile('reg') })
    await r.listen()
    expect((await (await client(p)).hello()).features).toContain('shutdown.scope')
  })

  it("shutdown{scope:'all'} kills every session and host, empties the registry, exits DONE", async () => {
    const p = uniq('ctl')
    const regFile = tmpFile('reg')
    const { r, exits } = makeRouter({ path: p, registryFile: regFile })
    await r.listen()
    const c = await client(p)
    await c.create('a', { command: 'bash' })
    await c.create('b', { command: 'bash' })
    const res = await c.shutdown({ scope: 'all' })
    expect(res).toEqual({ scope: 'all', killed: ['a', 'b'] })
    await new Promise((res2) => setTimeout(res2, 200))
    expect(exits).toEqual([EXIT_CODES.DONE])
    expect(JSON.parse(fs.readFileSync(regFile, 'utf8'))).toEqual([])
    for (const n of ['a', 'b']) {
      const h = new PipeClient({ path: hostPipeFor(n) })
      await expect(h.connect()).rejects.toBeTruthy() // host process (server) is gone
    }
  })

  it("shutdown (default 'control') keeps sessions and exits RESTART", async () => {
    const p = uniq('ctl')
    const regFile = tmpFile('reg')
    const { r, exits } = makeRouter({ path: p, registryFile: regFile })
    await r.listen()
    const c = await client(p)
    await c.create('keep', { command: 'bash' })
    expect(await c.shutdown()).toEqual({ scope: 'control' })
    await new Promise((res2) => setTimeout(res2, 200))
    expect(exits).toEqual([EXIT_CODES.RESTART])
    const { r: r2 } = makeRouter({ path: p, registryFile: regFile })
    await r2.listen()
    expect(await (await client(p)).has('keep')).toBe(true)
  })

  it('an unknown scope is rejected with InvalidOption and the router keeps running', async () => {
    const p = uniq('ctl')
    const { r, exits } = makeRouter({ path: p, registryFile: tmpFile('reg') })
    await r.listen()
    const c = await client(p)
    await expect(c.shutdown({ scope: 'everything' as 'all' })).rejects.toMatchObject({ code: 'InvalidOption' })
    expect(exits).toEqual([])
    expect(await c.ping()).toBe('pong')
  })

  it('idle: exits DONE only after idleMs with 0 sessions; a session resets the clock', async () => {
    let t = 0
    const p = uniq('ctl')
    const { r, exits } = makeRouter({ path: p, registryFile: tmpFile('reg'), idleMs: 30 * 60_000, idleCheckMs: 1e9, now: () => t })
    await r.listen()
    expect(await r.checkIdle()).toBe(false) // idle clock starts
    t += 20 * 60_000
    expect(await r.checkIdle()).toBe(false)
    const c = await client(p)
    await c.create('s', { command: 'bash' })
    t += 20 * 60_000
    expect(await r.checkIdle()).toBe(false) // has a session → clock reset
    await c.kill('s')
    expect(await r.checkIdle()).toBe(false) // idle again from now
    t += 30 * 60_000 - 1
    expect(await r.checkIdle()).toBe(false)
    t += 1
    expect(await r.checkIdle()).toBe(true)
    expect(exits).toEqual([EXIT_CODES.DONE])
    await expect(new PipeClient({ path: p }).connect()).rejects.toBeTruthy()
  })

  it('idle disabled (idleMs 0) never exits', async () => {
    let t = 0
    const { r, exits } = makeRouter({ path: uniq('ctl'), registryFile: tmpFile('reg'), idleMs: 0, now: () => t })
    await r.listen()
    t += 1e12
    expect(await r.checkIdle()).toBe(false)
    expect(exits).toEqual([])
  })
})

describe('lifecycle helpers', () => {
  it('idleMsFromEnv: unset → 30 min, 0 → off, minutes, invalid → default', () => {
    expect(idleMsFromEnv(undefined)).toBe(30 * 60_000)
    expect(idleMsFromEnv('')).toBe(30 * 60_000)
    expect(idleMsFromEnv('0')).toBe(0)
    expect(idleMsFromEnv('5')).toBe(5 * 60_000)
    expect(idleMsFromEnv('0.5')).toBe(30_000)
    const logs: string[] = []
    expect(idleMsFromEnv('-1', (l) => logs.push(l))).toBe(30 * 60_000)
    expect(idleMsFromEnv('abc', (l) => logs.push(l))).toBe(30 * 60_000)
    expect(logs).toHaveLength(2)
  })

  it('acquireLock: one holder at a time; released → acquirable; stale file reclaimed', async () => {
    const p = watchdogLockPath(uniq('ctl'))
    const a = await acquireLock(p)
    expect(a).not.toBeNull()
    expect(await acquireLock(p)).toBeNull()
    await releaseLock(a!, p)
    const b = await acquireLock(p)
    expect(b).not.toBeNull()
    await releaseLock(b!, p)
    fs.writeFileSync(p, '') // stale
    const c = await acquireLock(p)
    expect(c).toBeInstanceOf(net.Server)
    await releaseLock(c!, p)
  })
})
