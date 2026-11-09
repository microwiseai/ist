/**
 * R-CAP handshake: `hello` → { protocol, features }. A daemon without `hello` (≤0.3.x) answers
 * `unknown op`; PipeClient.hello maps that to protocol 0 / no features (fail-closed).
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
import { SessionRegistry } from './SessionRegistry.js'
import { LineDecoder, encodeMessage, PROTOCOL_FEATURES, PROTOCOL_VERSION, type Request } from './protocol.js'
import type { IPtyModule } from './pty-types.js'

const require = createRequire(import.meta.url)
const nodePty = require('node-pty') as IPtyModule
const sockPath = () => path.join(os.tmpdir(), `ist-hello-${process.pid}-${Math.random().toString(36).slice(2)}.sock`)

describe('hello handshake', () => {
  const cleanup: Array<() => unknown> = []
  afterEach(async () => {
    for (const c of cleanup.splice(0)) await c()
  })

  it('PipeServer answers protocol 1 with the feature list', async () => {
    const server = new PipeServer({ path: sockPath(), supervisor: new Supervisor({ ptyModule: nodePty, platform: 'linux' }) })
    await server.listen()
    const client = new PipeClient({ path: server.path })
    await client.connect()
    cleanup.push(() => client.close(), () => server.close())
    expect(PROTOCOL_VERSION).toBe(1)
    expect(await client.hello()).toEqual({ protocol: 1, features: [...PROTOCOL_FEATURES] })
    expect(PROTOCOL_FEATURES).toContain('sendText.bracketed')
  })

  it('Router answers hello itself (no host needed)', async () => {
    const control = sockPath()
    const store = { load: () => [], save: () => {} }
    const router = new Router({
      path: control,
      registry: new SessionRegistry(store as never),
      hostPipeFor: (n: string) => `${control}.${n}`,
      spawnHost: async () => {
        throw new Error('no hosts in this test')
      },
    } as never)
    await router.listen()
    const client = new PipeClient({ path: control })
    await client.connect()
    cleanup.push(() => client.close(), () => router.close())
    expect(await client.hello()).toEqual({ protocol: 1, features: [...PROTOCOL_FEATURES] })
  })

  it('an old daemon (unknown op) → protocol 0, no features', async () => {
    const p = sockPath()
    const old = net.createServer((sock) => {
      const dec = new LineDecoder()
      sock.on('data', (buf) => {
        for (const req of dec.push(buf.toString()) as Request[]) {
          sock.write(encodeMessage(req.op === 'ping' ? { id: req.id, ok: true, result: 'pong' } : { id: req.id, ok: false, error: 'unknown op' }))
        }
      })
    })
    await new Promise<void>((r) => old.listen(p, r))
    const client = new PipeClient({ path: p })
    await client.connect()
    cleanup.push(() => client.close(), () => new Promise((r) => old.close(r)), () => fs.rmSync(p, { force: true }))
    expect(await client.hello()).toEqual({ protocol: 0, features: [] })
  })
})
