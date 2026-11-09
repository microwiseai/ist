/**
 * F3 — PipeClient subscription resource cleanup. A subscribe() registers a dataSub (+ exitSub)
 * keyed by request id. Before the fix, the 'exit' push fired the exit callback but NEVER removed
 * the map entries, leaking the callbacks/closures for the client's lifetime and keeping the socket
 * ref'd (process alive) on a dead subscription. These tests assert the maps drain on exit and on
 * close(). Runs on Linux over a unix socket with a real node-pty (OS-agnostic transport).
 */
import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { Supervisor } from './Supervisor.js'
import { PipeServer } from './pipe-server.js'
import { PipeClient } from './pipe-client.js'
import type { IPtyModule } from './pty-types.js'

const require = createRequire(import.meta.url)
const nodePty = require('node-pty') as IPtyModule

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn: () => boolean, timeout = 4000): Promise<void> {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timeout')
    await sleep(25)
  }
}
function sockPath(): string {
  return path.join(os.tmpdir(), `ist-subs-test-${process.pid}-${Math.random().toString(36).slice(2)}.sock`)
}

/** Peek at the private subscription maps (whitebox — this is exactly what the fix drains). */
function subs(c: PipeClient) {
  return c as unknown as {
    dataSubs: Map<number, unknown>
    exitSubs: Map<number, unknown>
    pending: Map<number, unknown>
  }
}

describe('F3 PipeClient subscription cleanup', () => {
  let server: PipeServer
  let client: PipeClient
  afterEach(async () => {
    client?.close()
    await server?.close()
  })

  it('drains dataSubs/exitSubs when the session exits (no leak)', async () => {
    const sup = new Supervisor({ ptyModule: nodePty, platform: 'linux', defaultShell: 'bash' })
    server = new PipeServer({ path: sockPath(), supervisor: sup })
    await server.listen()
    client = new PipeClient({ path: server.path })
    await client.connect()

    // A session that emits output then exits on its own → server pushes 'exit' to the subscriber.
    await client.create('ist--subexit', {
      command: 'node',
      args: ['-e', "console.log('SUB_HELLO'); setTimeout(() => process.exit(0), 120)"],
    })

    let sawData = false
    let exitCode: number | undefined
    await client.subscribe(
      'ist--subexit',
      () => (sawData = true),
      (code) => (exitCode = code),
    )

    // While live: exactly one data + one exit subscription registered.
    expect(subs(client).dataSubs.size).toBe(1)
    expect(subs(client).exitSubs.size).toBe(1)

    await waitFor(() => exitCode !== undefined)
    expect(sawData).toBe(true)
    expect(exitCode).toBe(0)

    // After exit: both maps drained (the F3 fix) — no leaked callbacks/closures.
    expect(subs(client).dataSubs.size).toBe(0)
    expect(subs(client).exitSubs.size).toBe(0)
  })

  it('close() clears any lingering subscription/request state', async () => {
    const sup = new Supervisor({ ptyModule: nodePty, platform: 'linux', defaultShell: 'bash' })
    server = new PipeServer({ path: sockPath(), supervisor: sup })
    await server.listen()
    client = new PipeClient({ path: server.path })
    await client.connect()

    await client.create('ist--subclose', { command: 'bash' }) // long-lived: won't exit on its own
    await client.subscribe('ist--subclose', () => {}, () => {})
    expect(subs(client).dataSubs.size).toBe(1)

    client.close()

    // Hardening: closed client leaks no callback closures and no pending promises.
    expect(subs(client).dataSubs.size).toBe(0)
    expect(subs(client).exitSubs.size).toBe(0)
    expect(subs(client).pending.size).toBe(0)
  })
})
