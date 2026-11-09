/**
 * Subscription release (watch.stop() leak fix) over real IPC + real ptys:
 *   - PipeClient.subscribe resolves with an unsubscribe fn → server releases data sink AND exit cb
 *   - closing the client releases everything (server side)
 *   - through the Router: downstream unsubscribe / disconnect releases the HOST subscription
 * Plus the new wire ops (capture joinWrapped, logStart/logStop) end-to-end.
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
async function waitFor(fn: () => boolean | Promise<boolean>, timeout = 4000): Promise<void> {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error('waitFor timeout')
    await sleep(30)
  }
}
const sock = (tag: string) =>
  path.join(os.tmpdir(), `ist-${tag}-${process.pid}-${Math.random().toString(36).slice(2)}.sock`)

const servers: PipeServer[] = []
const clients: PipeClient[] = []
const routers: Router[] = []
afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  for (const r of routers.splice(0)) await r.close({ keepHosts: false }).catch(() => {})
  for (const s of servers.splice(0)) await s.close().catch(() => {})
})

async function hostWithSession(name: string) {
  const sup = new Supervisor({ ptyModule: nodePty, platform: 'linux', defaultShell: 'bash' })
  const server = new PipeServer({ path: sock('host'), supervisor: sup })
  await server.listen()
  servers.push(server)
  sup.create(name, { command: 'bash', cols: 40, rows: 10 })
  return { sup, server }
}
async function client(p: string) {
  const c = new PipeClient({ path: p })
  await c.connect()
  clients.push(c)
  return c
}

describe('PipeServer/PipeClient subscription release', () => {
  it('unsubscribe() releases the data sink AND the exit callback on the server', async () => {
    const { sup, server } = await hostWithSession('s1')
    const c = await client(server.path)
    const base = sup.subscriberCount('s1')
    let got = ''
    const off = await c.subscribe('s1', (d) => (got += d), () => {})
    expect(sup.subscriberCount('s1')).toBe(base + 2) // sink + exit cb
    await c.send('s1', 'echo SUB_ON', { enter: true })
    await waitFor(() => got.includes('SUB_ON'))
    await off()
    await waitFor(() => sup.subscriberCount('s1') === base)
    const before = got.length
    await c.send('s1', 'echo SUB_OFF', { enter: true })
    await sleep(200)
    expect(got.length).toBe(before) // no more chunks after unsubscribe
    await off() // idempotent
    sup.shutdown()
  })

  it('closing the client releases its subscriptions server-side', async () => {
    const { sup, server } = await hostWithSession('s2')
    const c = await client(server.path)
    const base = sup.subscriberCount('s2')
    await c.subscribe('s2', () => {})
    await c.subscribe('s2', () => {})
    expect(sup.subscriberCount('s2')).toBe(base + 4)
    c.close()
    await waitFor(() => sup.subscriberCount('s2') === base)
    sup.shutdown()
  })

  it('wire: capture joinWrapped + logStart/logStop (raw)', async () => {
    const { sup, server } = await hostWithSession('s3')
    const c = await client(server.path)
    const f = path.join(os.tmpdir(), `ist-wirelog-${process.pid}.raw`)
    try {
      await c.logStart('s3', f, 'raw')
      await c.send('s3', `printf '%s\\n' ${'X'.repeat(30)}${'Y'.repeat(30)}`, { enter: true })
      await waitFor(async () => (await c.capture('s3', { joinWrapped: true })).content.includes('X'.repeat(30) + 'Y'.repeat(30)))
      // default (no joinWrapped) keeps the 40-col soft wrap split
      expect((await c.capture('s3')).content).not.toContain('X'.repeat(30) + 'Y'.repeat(30))
      await c.logStop('s3', 'raw')
      expect(fs.readFileSync(f, 'utf8')).toContain('Y'.repeat(30))
    } finally {
      fs.rmSync(f, { force: true })
      sup.shutdown()
    }
  })
})

describe('Router forwards subscription release to the host', () => {
  it('downstream unsubscribe and disconnect release the host-side subscription', async () => {
    const sups = new Map<string, Supervisor>()
    const pipes = new Map<string, string>()
    const regFile = path.join(os.tmpdir(), `ist-reg-${process.pid}-${Math.random().toString(36).slice(2)}.json`)
    const router = new Router({
      path: sock('router'),
      registry: new SessionRegistry(new FileRegistryStore(regFile)),
      hostPipeFor: (n) => pipes.get(n) ?? (pipes.set(n, sock(`h-${n}`)), pipes.get(n)!),
      spawnHost: async (n, pipe) => {
        const sup = new Supervisor({ ptyModule: nodePty, platform: 'linux', defaultShell: 'bash' })
        const srv = new PipeServer({ path: pipe, supervisor: sup })
        await srv.listen()
        servers.push(srv)
        sups.set(n, sup)
        return { hostPid: 50000 }
      },
    })
    routers.push(router)
    await router.listen()
    try {
      const c1 = await client(router.path)
      await c1.create('rs', { command: 'bash' })
      const sup = sups.get('rs')!
      const base = sup.subscriberCount('rs')

      const off = await c1.subscribe('rs', () => {})
      await waitFor(() => sup.subscriberCount('rs') === base + 2)
      await off()
      await waitFor(() => sup.subscriberCount('rs') === base)

      const c2 = await client(router.path)
      await c2.subscribe('rs', () => {})
      await waitFor(() => sup.subscriberCount('rs') === base + 2)
      c2.close()
      await waitFor(() => sup.subscriberCount('rs') === base)
    } finally {
      fs.rmSync(regFile, { force: true })
    }
  })
})
