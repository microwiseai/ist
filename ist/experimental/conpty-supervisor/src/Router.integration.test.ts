/**
 * Router integration (R4 survival) — full routing + persistence + REATTACH over real IPC + real
 * ptys on Linux (unix sockets; OS-agnostic transport). Hosts are real in-process PipeServer +
 * Supervisor(node-pty bash) instances = faithful stand-ins for the detached host PROCESSES that
 * exist on win32. We simulate router death by closing the router with keepHosts:true (hosts stay
 * up), then boot a FRESH router over the SAME persisted registry and assert the session survived
 * and was reattached (still reachable, same pty).
 *
 * Cross-PROCESS survival (host as a separate OS process outliving the router process) is proven by
 * the PoC (conpty-daemon-survival-poc Phase C) and validated on Windows by detector; this test
 * proves the routing/registry/reattach machinery is correct.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { Supervisor } from './Supervisor.js'
import { PipeServer } from './pipe-server.js'
import { PipeClient } from './pipe-client.js'
import { Router } from './Router.js'
import { SessionRegistry, FileRegistryStore } from './SessionRegistry.js'
import type { IPtyModule } from './pty-types.js'

const require = createRequire(import.meta.url)
const nodePty = require('node-pty') as IPtyModule

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn: () => Promise<boolean>, timeout = 5000): Promise<void> {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error('waitFor timeout')
    await sleep(50)
  }
}
const uniq = (tag: string) =>
  path.join(os.tmpdir(), `ist-${tag}-${process.pid}-${Math.random().toString(36).slice(2)}.sock`)

// Track everything we create so afterEach tears it down (targeted, no broad kills).
const hosts: PipeServer[] = []
const routers: Router[] = []
const clients: PipeClient[] = []
const files: string[] = []

const hostPipeFor = (name: string) => uniqForName.get(name) ?? (() => {
  const p = uniq(`sess-${name}`)
  uniqForName.set(name, p)
  return p
})()
const uniqForName = new Map<string, string>()

/** Injected host spawner: start a REAL in-process PipeServer+Supervisor(bash) at `pipe`. */
let fakePid = 40000
async function spawnHost(_name: string, pipe: string): Promise<{ hostPid: number }> {
  const sup = new Supervisor({ ptyModule: nodePty, platform: 'linux', defaultShell: 'bash' })
  const server = new PipeServer({ path: pipe, supervisor: sup })
  await server.listen()
  hosts.push(server)
  return { hostPid: ++fakePid }
}

function newRouter(registryFile: string, control: string): Router {
  const registry = new SessionRegistry(new FileRegistryStore(registryFile))
  const router = new Router({ path: control, registry, hostPipeFor, spawnHost })
  routers.push(router)
  return router
}
async function newClient(path: string): Promise<PipeClient> {
  const c = new PipeClient({ path })
  await c.connect()
  clients.push(c)
  return c
}

afterEach(async () => {
  for (const c of clients) c.close()
  clients.length = 0
  for (const r of routers) await r.close({ keepHosts: false }).catch(() => {})
  routers.length = 0
  for (const h of hosts) await h.close().catch(() => {})
  hosts.length = 0
  for (const f of files) fs.rmSync(f, { force: true })
  files.length = 0
  uniqForName.clear()
})

describe('Router survival (route + persist + reattach)', () => {
  it('routes create/has/list/send/capture to per-session hosts', async () => {
    const regFile = uniq('reg') + '.json'
    files.push(regFile)
    const router = newRouter(regFile, uniq('ctl'))
    await router.listen()
    const client = await newClient(router.path)

    const { pid } = await client.create('ist--r1', { command: 'bash' })
    expect(pid).toBeGreaterThan(0)
    expect(await client.has('ist--r1')).toBe(true)
    expect((await client.list()).map((s) => s.name)).toContain('ist--r1')
    // 0.5.4: list rows carry the host pid (findSessionForPid matches a process under the host too).
    expect((await client.list()).find((s) => s.name === 'ist--r1')).toMatchObject({ pid, hostPid: fakePid })

    await client.send('ist--r1', 'echo ROUTED_MARK', { enter: true })
    await waitFor(async () => (await client.capture('ist--r1')).content.includes('ROUTED_MARK'))
    expect((await client.capture('ist--r1')).content).toContain('ROUTED_MARK')
  })

  it('SESSION SURVIVES router death + is REATTACHED on restart (headline R4 property)', async () => {
    const regFile = uniq('reg') + '.json'
    files.push(regFile)
    const control = uniq('ctl')

    // Boot #1: create a session, leave a marker in its pty.
    const router1 = newRouter(regFile, control)
    await router1.listen()
    const c1 = await newClient(router1.path)
    await c1.create('ist--surv', { command: 'bash' })
    await c1.send('ist--surv', 'echo SURVIVOR_MARK', { enter: true })
    await waitFor(async () => (await c1.capture('ist--surv')).content.includes('SURVIVOR_MARK'))

    // Registry was persisted.
    const persisted = JSON.parse(fs.readFileSync(regFile, 'utf8')) as Array<{ name: string }>
    expect(persisted.map((e) => e.name)).toContain('ist--surv')

    // SIMULATE ROUTER DEATH: close control plane, KEEP hosts alive (the whole point of method C).
    c1.close()
    await router1.close({ keepHosts: true })

    // Boot #2: a FRESH router over the SAME registry file; hosts are still up → reattach.
    const router2 = newRouter(regFile, uniq('ctl2'))
    await router2.listen()
    const c2 = await newClient(router2.path)

    expect(await c2.has('ist--surv')).toBe(true) // SURVIVED router restart + reattached
    // Same pty: the pre-restart marker is still on screen, and the session still accepts input.
    const cap = await c2.capture('ist--surv')
    expect(cap.content).toContain('SURVIVOR_MARK')
    await c2.send('ist--surv', 'echo AFTER_REATTACH', { enter: true })
    await waitFor(async () => (await c2.capture('ist--surv')).content.includes('AFTER_REATTACH'))
  })

  it('kill routes to the host, exits it, and removes it from the persisted registry', async () => {
    const regFile = uniq('reg') + '.json'
    files.push(regFile)
    const router = newRouter(regFile, uniq('ctl'))
    await router.listen()
    const client = await newClient(router.path)

    await client.create('ist--k', { command: 'bash' })
    expect(await client.has('ist--k')).toBe(true)
    await client.kill('ist--k')
    expect(await client.has('ist--k')).toBe(false)
    const persisted = JSON.parse(fs.readFileSync(regFile, 'utf8')) as unknown[]
    expect(persisted).toEqual([])
  })

  it('reattach prunes a STALE registry entry whose host is gone', async () => {
    const regFile = uniq('reg') + '.json'
    files.push(regFile)
    // Seed a registry pointing at a host pipe that nothing serves.
    fs.writeFileSync(
      regFile,
      JSON.stringify([
        {
          name: 'ist--ghost',
          pipe: uniq('nohost'),
          hostPid: 999999,
          meta: { name: 'ist--ghost', pid: 999999, createdAt: '2026-01-01T00:00:00Z', cols: 80, rows: 24 },
          createdAt: '2026-01-01T00:00:00Z',
        },
      ]),
    )
    const router = newRouter(regFile, uniq('ctl'))
    await router.listen() // reattach pings the (absent) host → prune
    const client = await newClient(router.path)
    expect(await client.has('ist--ghost')).toBe(false)
    expect(JSON.parse(fs.readFileSync(regFile, 'utf8'))).toEqual([])
  })

  it('subscribe streams host pty output back through the router', async () => {
    const regFile = uniq('reg') + '.json'
    files.push(regFile)
    const router = newRouter(regFile, uniq('ctl'))
    await router.listen()
    const client = await newClient(router.path)

    await client.create('ist--stream', { command: 'bash' })
    let streamed = ''
    await client.subscribe('ist--stream', (chunk) => (streamed += chunk))
    await client.send('ist--stream', 'echo ROUTER_STREAMED', { enter: true })
    await waitFor(async () => streamed.includes('ROUTER_STREAMED'))
    expect(streamed).toContain('ROUTER_STREAMED')
  })

  it('forwards create/rename title to the host (OSC-0 tab title on the stream)', async () => {
    const regFile = uniq('reg') + '.json'
    files.push(regFile)
    const router = newRouter(regFile, uniq('ctl'))
    await router.listen()
    const client = await newClient(router.path)

    await client.create('ist--ttl', { command: 'bash', title: '✽ ttl' })
    let streamed = ''
    await client.subscribe('ist--ttl', (chunk) => (streamed += chunk))
    await waitFor(async () => streamed.includes('\x1b]0;✽ ttl\x07'))
    await client.rename('ist--ttl', 'ist--ttl2', undefined, '⬢ ttl2')
    await waitFor(async () => streamed.includes('\x1b]0;⬢ ttl2\x07'))
    expect(streamed).not.toContain('\x1b]0;ist--ttl\x07')
  })
})
