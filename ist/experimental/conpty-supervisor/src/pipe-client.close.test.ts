/**
 * W-A A1 (supervisor side) — PipeClient on a lost connection. Before: after connect the client
 * never listened for 'close', so in-flight requests hung forever and callers could not tell the
 * daemon was gone. Now: in-flight requests reject with code 'ConnectionClosed', live subscriptions
 * are dropped (no fake 'exit'), and a public onClose(cb) fires once — not after our own close().
 * Unix sockets on Linux (OS-agnostic transport).
 */
import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { Supervisor } from './Supervisor.js'
import { PipeServer } from './pipe-server.js'
import { PipeClient } from './pipe-client.js'
import type { IPtyModule } from './pty-types.js'

const require = createRequire(import.meta.url)
const nodePty = require('node-pty') as IPtyModule

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const sockPath = () => path.join(os.tmpdir(), `ist-close-test-${process.pid}-${Math.random().toString(36).slice(2)}.sock`)
const settle = (p: Promise<unknown>) => p.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }))
const internals = (c: PipeClient) => c as unknown as { socket?: net.Socket; pending: Map<number, unknown>; dataSubs: Map<number, unknown>; exitSubs: Map<number, unknown> }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const f of cleanups.reverse()) await f()
  cleanups.length = 0
})

/** A server that accepts and never answers; `drop()` cuts every connection. */
async function silentServer(): Promise<{ path: string; drop(): void }> {
  const p = sockPath()
  const socks = new Set<net.Socket>()
  const server = net.createServer((s) => {
    socks.add(s)
    s.on('error', () => {})
  })
  await new Promise<void>((r) => server.listen(p, r))
  cleanups.push(() => {
    socks.forEach((s) => s.destroy())
    return new Promise<void>((r) => server.close(() => r()))
  })
  return { path: p, drop: () => socks.forEach((s) => s.destroy()) }
}

async function realServer(): Promise<{ path: string; server: PipeServer }> {
  const p = sockPath()
  const server = new PipeServer({ path: p, supervisor: new Supervisor({ ptyModule: nodePty, platform: 'linux', defaultShell: 'bash' }) })
  await server.listen()
  cleanups.push(() => server.close().catch(() => {}))
  return { path: p, server }
}

describe('PipeClient — connection lost from the far side', () => {
  it('rejects in-flight requests with ConnectionClosed and fires onClose once', async () => {
    const srv = await silentServer()
    const c = new PipeClient({ path: srv.path })
    await c.connect()
    cleanups.push(() => c.close())
    const closes: Array<Error | undefined> = []
    c.onClose((e) => closes.push(e))
    const a = settle(c.has('x'))
    const b = settle(c.list())
    await sleep(30)
    srv.drop()
    const [ra, rb] = await Promise.all([a, b])
    for (const r of [ra, rb]) {
      expect(r.ok).toBe(false)
      expect((r as { e: { code: string } }).e.code).toBe('ConnectionClosed')
    }
    await sleep(10)
    expect(closes).toHaveLength(1)
    expect((closes[0] as { code?: string }).code).toBe('ConnectionClosed')
    expect(internals(c).pending.size).toBe(0)
    expect(() => c.has('x')).toThrow(/not connected/) // later requests fail fast
  })

  it('a pending subscribe rejects; a live subscription is dropped without a fake exit', async () => {
    const { path: p, server } = await realServer()
    const c = new PipeClient({ path: p })
    await c.connect()
    cleanups.push(() => c.close())
    await c.create('s1', { command: 'bash', args: ['--norc'] })
    let exits = 0
    await c.subscribe('s1', () => {}, () => exits++)
    expect(internals(c).dataSubs.size).toBe(1)
    let closed = 0
    c.onClose(() => closed++)
    await server.close()
    for (let t = Date.now(); closed === 0 && Date.now() - t < 3000; ) await sleep(20)
    expect(closed).toBe(1)
    expect(exits).toBe(0) // the session did not end; the connection did
    expect(internals(c).dataSubs.size).toBe(0)
    expect(internals(c).exitSubs.size).toBe(0)
  })

  it('onClose registered after the loss is called on the next tick; the disposer unregisters', async () => {
    const srv = await silentServer()
    const c = new PipeClient({ path: srv.path })
    await c.connect()
    cleanups.push(() => c.close())
    let disposed = 0
    const off = c.onClose(() => disposed++)
    off()
    srv.drop()
    await sleep(30)
    expect(disposed).toBe(0)
    const late = await new Promise<Error | undefined>((r) => c.onClose(r))
    expect((late as { code?: string }).code).toBe('ConnectionClosed')
  })

  it('a post-connect socket error is reported through onClose, not an unhandled error event', async () => {
    const srv = await silentServer()
    const c = new PipeClient({ path: srv.path })
    await c.connect()
    cleanups.push(() => c.close())
    const got = new Promise<Error | undefined>((r) => c.onClose(r))
    const pending = settle(c.ping())
    internals(c).socket!.destroy(new Error('boom'))
    const e = await got
    expect(e?.message).toMatch(/boom/)
    expect((await pending).ok).toBe(false)
  })

  it('our own close() does not fire onClose; reconnecting the same client works again', async () => {
    const { path: p } = await realServer()
    const c = new PipeClient({ path: p })
    await c.connect()
    cleanups.push(() => c.close())
    let closed = 0
    c.onClose(() => closed++)
    c.close()
    await sleep(30)
    expect(closed).toBe(0)
    await c.connect()
    expect(await c.has('nope')).toBe(false)
  })
})
