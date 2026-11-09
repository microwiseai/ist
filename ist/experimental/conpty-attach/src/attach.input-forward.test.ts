/**
 * F2 (win32-live-findings) — D5 regression: an attach's stdin bytes MUST be forwarded to the
 * supervisor-owned pty's `write()`.
 *
 * Symptom was "screen paints but input is dead". This locks the INPUT path end-to-end,
 * deterministically, on Linux via node-pty DI: a FakePty that RECORDS every write() is driven
 * through the REAL chain — ConsoleAttachBridge → PipeClient.sendText → PipeServer →
 * Supervisor.sendText → pty.write — over a real unix socket. We assert the exact typed bytes land
 * in `pty.write` (not via an indirect echo), so a future unwiring of the input path fails here.
 */
import { EventEmitter } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Supervisor, PipeServer, PipeClient } from '@ist/conpty-supervisor'
import type { IPty, IPtyForkOptions, IPtyModule } from '@ist/conpty-supervisor'
import { ConsoleAttachBridge } from './ConsoleAttachBridge.js'
import type { ConsoleController } from './types.js'

/** node-pty stand-in that records every byte written to the pty (the "keystrokes → session" sink). */
class RecordingPty implements IPty {
  readonly pid = 4321
  readonly writes: string[] = []
  onData(_cb: (data: string) => void): void {
    /* no output needed — this test only proves the INPUT direction */
  }
  onExit(_cb: (e: { exitCode: number; signal?: number }) => void): void {}
  write(data: string): void {
    this.writes.push(data)
  }
  resize(_cols: number, _rows: number): void {}
  kill(_signal?: string): void {}
}

class RecordingPtyModule implements IPtyModule {
  last?: RecordingPty
  spawn(_file: string, _args: string[] | string, _opts: IPtyForkOptions): IPty {
    const pty = new RecordingPty()
    this.last = pty
    return pty
  }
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
  enterRaw() {}
  restore() {}
  size() {
    return { cols: 80, rows: 24 }
  }
  onResize() {
    return () => {}
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn: () => boolean, timeout = 4000, step = 20) {
  const s = Date.now()
  while (!fn()) {
    if (Date.now() - s > timeout) return false
    await sleep(step)
  }
  return true
}

describe('attach input-forward (F2 D5, FakePty DI)', () => {
  const sockPath = path.join(os.tmpdir(), `ist-attach-inpfwd-${process.pid}.sock`)
  let server: InstanceType<typeof PipeServer>
  let client: InstanceType<typeof PipeClient>
  let ptyModule: RecordingPtyModule

  afterEach(async () => {
    try {
      client?.close()
    } catch {
      /* ignore */
    }
    try {
      await server?.close()
    } catch {
      /* ignore */
    }
  })

  it('forwards typed stdin bytes all the way to pty.write (bridge → pipe → Supervisor → pty)', async () => {
    ptyModule = new RecordingPtyModule()
    // Inject the recording pty + a noop kill strategy (no real process to signal); force linux.
    const sup = new Supervisor({ ptyModule, killStrategy: () => {}, platform: 'linux' })
    server = new PipeServer({ path: sockPath, supervisor: sup })
    await server.listen()
    client = new PipeClient({ path: sockPath })
    await client.connect()
    await client.create('inpSess', { command: 'bash', cols: 80, rows: 24 })

    const stdin = new ScriptedStdin()
    const bridge = new ConsoleAttachBridge({
      client: client as never,
      name: 'inpSess',
      stdin: stdin as never,
      stdout: new CapturingStdout(),
      console: new NoopConsole(),
      log: () => {},
    })
    const run = bridge.run()
    await sleep(100) // let has()/subscribe wire up before typing

    stdin.type('echo hi\r')
    stdin.typeBytes(0x1b, 0x5b, 0x41) // Up arrow: ESC [ A

    const pty = ptyModule.last!
    const gotLine = await waitFor(() => pty.writes.join('').includes('echo hi\r'))
    const gotArrow = await waitFor(() =>
      pty.writes.some((w) => Buffer.from(w, 'utf8').equals(Buffer.from([0x1b, 0x5b, 0x41]))),
    )

    expect(gotLine).toBe(true) // literal keystrokes reached the pty write
    expect(gotArrow).toBe(true) // raw VT sequence (arrow key) reached the pty write verbatim

    stdin.typeBytes(0x1d) // Ctrl-] detach → settle run()
    await run
  })

  it('input reaches pty.write via the real chain even when the output subscribe STALLS (F2 ordering)', async () => {
    // End-to-end (real PipeServer/Supervisor/FakePty) proof that the INPUT direction is not gated on
    // the OUTPUT stream: we wrap the real client so `subscribe` never resolves (a stalled daemon
    // output stream), while has/capture/sendText delegate to the real pipe. Typed bytes must still
    // land in pty.write. On the pre-fix ordering (input wired after `await subscribe`) they would not.
    ptyModule = new RecordingPtyModule()
    const sup = new Supervisor({ ptyModule, killStrategy: () => {}, platform: 'linux' })
    server = new PipeServer({ path: sockPath + '3', supervisor: sup })
    await server.listen()
    client = new PipeClient({ path: sockPath + '3' })
    await client.connect()
    await client.create('inpSess3', { command: 'bash' })

    const stalledOutputClient = {
      has: (n: string) => client.has(n),
      capture: (n: string, o?: { ansi?: boolean }) => client.capture(n, o),
      subscribe: () =>
        new Promise<void>(() => {
          /* output stream never starts */
        }),
      sendText: (n: string, t: string) => client.sendText(n, t), // real → Supervisor → pty.write
    }

    const stdin = new ScriptedStdin()
    const bridge = new ConsoleAttachBridge({
      client: stalledOutputClient as never,
      name: 'inpSess3',
      stdin: stdin as never,
      stdout: new CapturingStdout(),
      console: new NoopConsole(),
      log: () => {},
    })
    void bridge.run()
    await sleep(100)

    stdin.type('echo hi\r')
    const pty = ptyModule.last!
    const got = await waitFor(() => pty.writes.join('').includes('echo hi\r'))
    expect(got).toBe(true) // reached pty.write despite the stalled output subscribe

    stdin.typeBytes(0x1d) // detach still settles even with a hung subscribe
  })

  it('detach key is consumed locally and is NOT written to the pty', async () => {
    ptyModule = new RecordingPtyModule()
    const sup = new Supervisor({ ptyModule, killStrategy: () => {}, platform: 'linux' })
    server = new PipeServer({ path: sockPath + '2', supervisor: sup })
    await server.listen()
    client = new PipeClient({ path: sockPath + '2' })
    await client.connect()
    await client.create('inpSess2', { command: 'bash' })

    const stdin = new ScriptedStdin()
    const bridge = new ConsoleAttachBridge({
      client: client as never,
      name: 'inpSess2',
      stdin: stdin as never,
      stdout: new CapturingStdout(),
      console: new NoopConsole(),
      log: () => {},
    })
    const run = bridge.run()
    await sleep(100)

    stdin.typeBytes(0x1d) // detach only
    const reason = await run
    expect(reason).toBe('detach')

    await sleep(50)
    const pty = ptyModule.last!
    // the detach byte must never be forwarded to the session
    expect(pty.writes.some((w) => Buffer.from(w, 'utf8').includes(0x1d))).toBe(false)
  })
})
