/**
 * W-A A1 against the REAL supervisor (installed @ist/conpty-supervisor): Router + per-session host
 * (in-process PipeServer + Supervisor over node-pty bash, unix sockets). The router is restarted
 * the way the watchdog does it (close keepHosts → fresh Router over the same registry, ~0.5s
 * later). The SAME long-lived ConPtyCore instance must recover without dispose(): has/capture/
 * input work again, the session survived, a raw watch ended with onError.
 * Linux only (no ConPTY needed: the transport and routing are OS-agnostic).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createRequire } from 'module'
import os from 'os'
import path from 'path'
import fs from 'fs'
import { ConPtyCore } from './ConPtyCore.js'
import { ServerUnavailableError } from '../errors.js'

const require = createRequire(import.meta.url)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
let sup: Any
let nodePty: Any
try {
  sup = await import('@ist/conpty-supervisor')
  nodePty = require('node-pty')
} catch {
  sup = undefined
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn: () => Promise<boolean>, timeout = 5000): Promise<void> {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error('waitFor timeout')
    await sleep(50)
  }
}
const uniq = (tag: string) => path.join(os.tmpdir(), `ist-a1-${tag}-${process.pid}-${Math.random().toString(36).slice(2)}.sock`)

const hosts: Any[] = []
const routers: Any[] = []
const files: string[] = []
const cores: ConPtyCore[] = []
const hostPipes = new Map<string, string>()

function newRouter(registryFile: string, control: string): Any {
  const router = new sup.Router({
    path: control,
    registry: new sup.SessionRegistry(new sup.FileRegistryStore(registryFile)),
    hostPipeFor: (n: string) => hostPipes.get(n) ?? (hostPipes.set(n, uniq('sess')), hostPipes.get(n)!),
    spawnHost: async (_n: string, pipe: string) => {
      const server = new sup.PipeServer({ path: pipe, supervisor: new sup.Supervisor({ ptyModule: nodePty, platform: 'linux', defaultShell: 'bash' }) })
      await server.listen()
      hosts.push(server)
      return { hostPid: 1 }
    },
  })
  routers.push(router)
  return router
}

afterEach(async () => {
  for (const c of cores) await c.dispose()
  cores.length = 0
  for (const r of routers) await r.close({ keepHosts: false }).catch(() => {})
  routers.length = 0
  for (const h of hosts) await h.close().catch(() => {})
  hosts.length = 0
  for (const f of files) fs.rmSync(f, { force: true })
  files.length = 0
  hostPipes.clear()
})

describe.skipIf(!sup || process.platform === 'win32')('ConPtyCore — router restart with a long-lived consumer (real supervisor)', () => {
  it('recovers on the same instance; the session survives; a raw watch reports the drop', async () => {
    const control = uniq('ctl')
    const registryFile = path.join(os.tmpdir(), `ist-a1-reg-${process.pid}-${Date.now()}.json`)
    files.push(registryFile)
    await newRouter(registryFile, control).listen()

    const b = new ConPtyCore({ pipePath: control, autoStartDaemon: false, namespace: 'a1-' })
    cores.push(b)
    await b.createSession('s1', { argv: ['bash', '--norc', '--noprofile'], env: { PS1: '$ ' } })
    await b.typeText('s1', 'echo before-$((40+2))\r')
    await waitFor(async () => (await b.capture('s1')).text.includes('before-42'))
    expect(b.hello.protocol).toBeGreaterThanOrEqual(1)

    const errors: Error[] = []
    const w = b.watch('s1', () => {}, { mode: 'raw', onError: (e) => errors.push(e) })
    await sleep(200)

    // router dies (hosts survive) …
    await routers[0].close({ keepHosts: true })
    await waitFor(async () => errors.length > 0, 2000)
    expect(errors[0]).toBeInstanceOf(ServerUnavailableError)
    w.stop()

    // … and the "watchdog" brings a fresh router up ~0.5s later, over the same registry.
    const restarted = (async () => {
      await sleep(500)
      await newRouter(registryFile, control).listen()
    })()
    // Called while the router is still down: re-dials through the grace period, no dispose().
    expect(await b.hasSession('s1')).toBe(true)
    await restarted
    expect(b.hello.protocol).toBeGreaterThanOrEqual(1)
    expect((await b.capture('s1')).text).toContain('before-42') // same pty, screen kept
    await b.typeText('s1', 'echo after-$((50+5))\r')
    await waitFor(async () => (await b.capture('s1')).text.includes('after-55'))
    expect((await b.listSessions()).map((s) => s.name)).toEqual(['s1'])
  }, 20_000)

  it('a router that stays down is plain "no daemon" again after the grace period', async () => {
    const control = uniq('ctl')
    const registryFile = path.join(os.tmpdir(), `ist-a1-reg-${process.pid}-${Date.now()}-b.json`)
    files.push(registryFile)
    await newRouter(registryFile, control).listen()
    const b = new ConPtyCore({ pipePath: control, autoStartDaemon: false, namespace: 'a1-' })
    cores.push(b)
    expect(await b.listSessions()).toEqual([])
    await routers[0].close({ keepHosts: true })
    await sleep(50)
    const t0 = Date.now()
    expect(await b.hasSession('s1', { timeoutMs: 8000 })).toBe(false)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2500) // waited for the watchdog first
  }, 20_000)
})
