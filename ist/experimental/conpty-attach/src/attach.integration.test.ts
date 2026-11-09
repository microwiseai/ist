/**
 * L2-Linux — real round-trip integration (bonus coverage the plan didn't assume was possible).
 *
 * The supervisor stack is OS-agnostic and loads node-pty on Linux, so we can run the FULL attach
 * path against a REAL pty over a REAL named-pipe/unix-socket here — the same code path the Windows
 * E2E exercises, just with bash instead of cmd.exe and a unix socket instead of a Windows pipe.
 * This gives us live proof of input→pipe→pty→subscribe→stdout + detach semantics on Linux CI now;
 * the Windows-node payload (payload/attach-e2e.mjs) then confirms the ConPTY-specific edges.
 *
 * Requires node-pty (present in the supervisor's node_modules). If it can't load, the suite is
 * skipped transparently rather than failing.
 */

import { EventEmitter } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Supervisor, PipeServer, PipeClient } from '@ist/conpty-supervisor'
import { ConsoleAttachBridge } from './ConsoleAttachBridge.js'
import type { ConsoleController } from './types.js'

let ptyOk = true
try {
  await import('node-pty')
} catch {
  ptyOk = false
}

class ScriptedStdin extends EventEmitter {
  type(text: string) {
    this.emit('data', Buffer.from(text, 'utf8'))
  }
  typeBytes(...b: number[]) {
    this.emit('data', Buffer.from(b))
  }
}
class CapturingStdout {
  buf = ''
  write(chunk: string) {
    this.buf += chunk
  }
}
class NoopConsole implements ConsoleController {
  entered = 0
  restored = 0
  enterRaw() {
    this.entered++
  }
  restore() {
    this.restored++
  }
  size() {
    return { cols: 80, rows: 24 }
  }
  onResize() {
    return () => {}
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn: () => boolean, timeout = 8000, step = 50) {
  const s = Date.now()
  while (!fn()) {
    if (Date.now() - s > timeout) return false
    await sleep(step)
  }
  return true
}

const runIf = ptyOk ? describe : describe.skip

runIf('attach real round-trip (Linux pty over pipe)', () => {
  const sockPath = path.join(os.tmpdir(), `ist-attach-it-${process.pid}.sock`)
  let server: InstanceType<typeof PipeServer>
  let client: InstanceType<typeof PipeClient>

  beforeAll(async () => {
    const sup = new Supervisor()
    server = new PipeServer({ path: sockPath, supervisor: sup })
    await server.listen()
    client = new PipeClient({ path: sockPath })
    await client.connect()
    await client.create('itSess', { command: 'bash', cols: 80, rows: 24 })
  })

  afterAll(async () => {
    try {
      client.close()
    } catch {
      /* ignore */
    }
    try {
      await server.close()
    } catch {
      /* ignore */
    }
  })

  it('streams real pty output and forwards typed input, detach keeps the session alive', async () => {
    const stdin = new ScriptedStdin()
    const stdout = new CapturingStdout()
    const console2 = new NoopConsole()
    const bridge = new ConsoleAttachBridge({
      client: client as never,
      name: 'itSess',
      stdin: stdin as never,
      stdout,
      console: console2,
      log: () => {},
    })
    const run = bridge.run()
    await sleep(300)
    expect(console2.entered).toBe(1) // raw mode entered after has() ok

    stdin.type('echo ATTACH_RT_OK\n')
    const streamed = await waitFor(() => stdout.buf.includes('ATTACH_RT_OK'))
    expect(streamed).toBe(true) // input → pipe → real pty → subscribe → stdout

    stdin.typeBytes(0x1d) // Ctrl-] detach
    const reason = await run
    expect(reason).toBe('detach')
    expect(console2.restored).toBe(1)
    expect(await client.has('itSess')).toBe(true) // session survived detach

    await client.kill('itSess')
    expect(await client.has('itSess')).toBe(false)
  })

  it('propagates resize over the real pipe (w1 resize wire op)', async () => {
    // Fresh session; drive a console resize and confirm the daemon applied new geometry.
    await client.create('itResize', { command: 'bash', cols: 80, rows: 24 })
    const stdin = new ScriptedStdin()
    const stdout = new CapturingStdout()
    // console whose size()/onResize the bridge reads on resize
    let fireResize: (() => void) | undefined
    const console2: ConsoleController = {
      enterRaw() {},
      restore() {},
      size: () => ({ cols: 132, rows: 43 }),
      onResize: (cb) => {
        fireResize = cb
        return () => {
          fireResize = undefined
        }
      },
    }
    const bridge = new ConsoleAttachBridge({
      client: client as never,
      name: 'itResize',
      stdin: stdin as never,
      stdout,
      console: console2,
      log: () => {},
    })
    const run = bridge.run()
    await sleep(200)
    expect(typeof fireResize).toBe('function') // resize wired (client.resize is present)
    fireResize?.()
    await sleep(200) // let the async resize op round-trip to the daemon
    const meta = (await client.list()).find((s) => s.name === 'itResize') as
      | { cols?: number; rows?: number }
      | undefined
    expect(meta?.cols).toBe(132)
    expect(meta?.rows).toBe(43)

    stdin.typeBytes(0x1d)
    await run
    await client.kill('itResize')
  })
})
