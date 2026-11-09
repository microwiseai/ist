/**
 * 0.5 session-end semantics (E1/E3/E4/E5 findings, tmux parity):
 *   - a session whose process exits is REMOVED: has=false, list omits it, send/capture throw
 *     SessionNotFoundError, the name can be created again;
 *   - kill/exit fire onSessionEnd (the daemon's host mode exits on it);
 *   - the router drops a session whose host connection is lost, notifies its subscribers, and cleans
 *     up a host whose create failed.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { Supervisor, SessionNotFoundError } from './Supervisor.js'
import { Router, defaultHostPipeFor, type HostClient } from './Router.js'
import { SessionRegistry, type RegistryEntry } from './SessionRegistry.js'
import { PipeClient } from './pipe-client.js'
import type { IPtyModule } from './pty-types.js'

const require = createRequire(import.meta.url)
const nodePty = require('node-pty') as IPtyModule
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn: () => boolean | Promise<boolean>, timeout = 5000): Promise<void> {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error('waitFor timeout')
    await sleep(30)
  }
}

describe('Supervisor: exited session is removed (E1/E3)', () => {
  let sup: Supervisor
  afterEach(() => sup?.shutdown())

  it('exit → has/list false, send/capture throw, onSessionEnd(exit, code), same name reusable', async () => {
    const ends: Array<[string, string, number | undefined]> = []
    sup = new Supervisor({ ptyModule: nodePty, platform: 'linux', onSessionEnd: (n, r, c) => ends.push([n, r, c]) })
    let exitCode: number | undefined
    sup.create('ist--e1', { command: 'bash', args: ['-c', 'sleep 0.2; exit 3'] })
    sup.onExit('ist--e1', (c) => (exitCode = c))
    await waitFor(() => !sup.has('ist--e1'))
    expect(exitCode).toBe(3)
    expect(sup.list()).toEqual([])
    expect(() => sup.send('ist--e1', 'x')).toThrow(SessionNotFoundError)
    expect(() => sup.capture('ist--e1')).toThrow(SessionNotFoundError)
    expect(ends).toEqual([['ist--e1', 'exit', 3]])
    sup.create('ist--e1', { command: 'bash', args: ['-c', 'sleep 5'] })
    expect(sup.has('ist--e1')).toBe(true)
  })

  it('kill → onSessionEnd(kill) once (no second exit notification)', async () => {
    const ends: string[] = []
    sup = new Supervisor({ ptyModule: nodePty, platform: 'linux', onSessionEnd: (n, r) => ends.push(`${n}:${r}`) })
    sup.create('ist--k', { command: 'bash', args: ['-c', 'sleep 5'] })
    sup.kill('ist--k')
    await sleep(300)
    expect(ends).toEqual(['ist--k:kill'])
    expect(sup.size).toBe(0)
  })

  it('settled() waits for an async kill strategy', async () => {
    let done = false
    sup = new Supervisor({
      ptyModule: nodePty,
      platform: 'linux',
      killStrategy: (pty) => {
        pty.kill('SIGKILL')
        return sleep(100).then(() => void (done = true))
      },
    })
    sup.create('ist--s', { command: 'bash', args: ['-c', 'sleep 5'] })
    sup.kill('ist--s')
    expect(done).toBe(false)
    await sup.settled()
    expect(done).toBe(true)
  })
})

describe('defaultHostPipeFor (0.5)', () => {
  it('name only → pre-0.5 layout', () => {
    expect(defaultHostPipeFor('a b', 'win32')).toBe('\\\\.\\pipe\\ist-sess-a_b')
  })
  it('bound to the control pipe + nonce', () => {
    expect(defaultHostPipeFor('ist--x', 'win32', { control: '\\\\.\\pipe\\ist-test', nonce: 'ab12' })).toBe('\\\\.\\pipe\\ist-test-sess-ist--x-ab12')
    expect(defaultHostPipeFor('ist--x', 'linux', { control: '/tmp/ctl.sock', nonce: 'ab12' })).toBe('/tmp/ctl-sess-ist--x-ab12.sock')
  })
})

/** Scriptable fake host client. */
function fakeHost(opts: { hostPid?: number; helloPid?: number; createFails?: boolean } = {}) {
  const closeCbs: Array<() => void> = []
  const calls: string[] = []
  let exitCb: ((c: number) => void) | undefined
  const c: HostClient = {
    async connect() {},
    async hello() {
      return { protocol: 1, features: [], pid: opts.helloPid ?? opts.hostPid }
    },
    async create(name) {
      calls.push('create')
      if (opts.createFails) throw new Error('spawn failed')
      return { pid: 7, meta: { name, pid: 7, createdAt: 'now', cols: 80, rows: 24 } }
    },
    async send() {},
    async sendText() {},
    async capture() {
      return { content: '', lineCount: 0, capturedAt: 'now' }
    },
    async has() {
      return false
    },
    async rename() {},
    async resize() {},
    async subscribe(_n, _d, onExit) {
      exitCb = onExit
      return async () => {}
    },
    async logStart() {},
    async logStop() {},
    async kill() {
      calls.push('kill')
    },
    async shutdown() {
      calls.push('shutdown')
    },
    close() {
      calls.push('close')
    },
    onClose(cb) {
      closeCbs.push(cb)
      return () => {}
    },
  }
  return { c, calls, lose: () => closeCbs.forEach((f) => f()), exit: (code: number) => exitCb?.(code) }
}

function memRegistry(): SessionRegistry {
  let data: RegistryEntry[] = []
  return new SessionRegistry({ load: () => data, save: (e) => (data = e) })
}
const uniq = () => path.join(os.tmpdir(), `ist-se-${process.pid}-${Math.random().toString(36).slice(2)}.sock`)

describe('Router: dead hosts and failed creates (E1/E4)', () => {
  const routers: Router[] = []
  const clients: PipeClient[] = []
  afterEach(async () => {
    for (const c of clients) c.close()
    clients.length = 0
    for (const r of routers) await r.close()
    routers.length = 0
  })
  async function setup(hosts: ReturnType<typeof fakeHost>[], extra: Partial<ConstructorParameters<typeof Router>[0]> = {}) {
    let i = 0
    let pid = 50000
    const control = uniq()
    const r = new Router({
      path: control,
      registry: memRegistry(),
      spawnHost: async () => ({ hostPid: ++pid }),
      makeClient: () => hosts[Math.min(i++, hosts.length - 1)].c,
      ...extra,
    })
    routers.push(r)
    await r.listen()
    const cl = new PipeClient({ path: control })
    await cl.connect()
    clients.push(cl)
    return cl
  }

  it('host connection lost (+ ping fails) → has/list false, subscriber gets exit, name reusable', async () => {
    const h1 = fakeHost({ hostPid: 50001 })
    const pingProbe = fakeHost({ hostPid: 50001 })
    pingProbe.c.connect = async () => {
      throw new Error('ENOENT')
    }
    const h2 = fakeHost({ hostPid: 50002 })
    const cl = await setup([h1, pingProbe, h2])
    await cl.create('ist--a', { command: 'x' })
    let exited: number | undefined
    await cl.subscribe('ist--a', () => {}, (c) => (exited = c))
    expect(await cl.has('ist--a')).toBe(true)
    h1.lose()
    await waitFor(async () => !(await cl.has('ist--a')))
    expect(await cl.list()).toEqual([])
    await waitFor(() => exited !== undefined)
    expect(exited).toBe(-1)
    await expect(cl.send('ist--a', 'x')).rejects.toMatchObject({ code: 'SessionNotFoundError' })
    await cl.create('ist--a', { command: 'x' })
    expect(await cl.has('ist--a')).toBe(true)
  })

  it('isHostAlive=false → pruned from has/list', async () => {
    let alive = true
    const cl = await setup([fakeHost({ hostPid: 50001 })], { isHostAlive: () => alive })
    await cl.create('ist--p', { command: 'x' })
    expect((await cl.list()).length).toBe(1)
    alive = false
    expect(await cl.has('ist--p')).toBe(false)
    expect(await cl.list()).toEqual([])
  })

  it('create fails on the host → host shut down + killed, nothing registered', async () => {
    const killed: number[] = []
    const h = fakeHost({ hostPid: 50001, createFails: true })
    const cl = await setup([h], { killHost: (p) => killed.push(p) })
    await expect(cl.create('ist--f', { command: 'x' })).rejects.toThrow(/spawn failed/)
    expect(h.calls).toEqual(['create', 'shutdown', 'close'])
    expect(killed).toEqual([50001])
    expect(await cl.has('ist--f')).toBe(false)
  })

  it('pipe answered by another pid → refused, the stranger is NOT shut down', async () => {
    const killed: number[] = []
    const h = fakeHost({ hostPid: 50001, helloPid: 999 })
    const cl = await setup([h], { killHost: (p) => killed.push(p) })
    await expect(cl.create('ist--g', { command: 'x' })).rejects.toThrow(/answered by pid 999/)
    expect(h.calls).toEqual(['close'])
    expect(killed).toEqual([50001])
  })
})

describe('daemonSpawnEnv', () => {
  it('drops NODE_OPTIONS / VSCODE_INSPECTOR_OPTIONS (any case), keeps the rest, adds extras', async () => {
    const { daemonSpawnEnv } = await import('./lifecycle.js')
    expect(daemonSpawnEnv({ NODE_OPTIONS: 'a', node_options: 'b', VSCODE_INSPECTOR_OPTIONS: 'c', PATH: 'p' }, { X: '1' })).toEqual({ PATH: 'p', X: '1' })
  })
})

describe('protectPipeIfElevated', () => {
  it('non-win32 / disabled → skipped; win32 → helper verdict, pipe passed by env; failure → FAIL', async () => {
    const { protectPipeIfElevated, PIPE_ACL_PS } = await import('./pipeAcl.js')
    expect(await protectPipeIfElevated('p', { platform: 'linux' })).toBe('skipped')
    expect(await protectPipeIfElevated('p', { platform: 'win32', env: { IST_SUPERVISOR_PIPE_ACL: '0' } })).toBe('skipped')
    let seen = ''
    expect(await protectPipeIfElevated('\\\\.\\pipe\\x', { platform: 'win32', env: {}, run: async (_s, e) => ((seen = e.IST_ACL_PIPE!), 'x\r\nprotected\r\n') })).toBe('protected')
    expect(seen).toBe('\\\\.\\pipe\\x')
    expect(await protectPipeIfElevated('p', { platform: 'win32', env: {}, run: async () => { throw new Error('no ps') } })).toBe('FAIL no ps')
    // never an all-accounts grant
    expect(PIPE_ACL_PS).not.toMatch(/;;;(WD|AU|BU)\)/)
    expect(PIPE_ACL_PS).toContain('(ML;;NW;;;ME)')
  })
})
