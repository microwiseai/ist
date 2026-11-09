/**
 * L1 — Linux DI unit tests (PLAN §6). Fakes for AttachClient / ConsoleController / stdin / stdout
 * exercise the ENTIRE bridge control flow OS-agnostically. The only thing these can't cover is
 * real Windows console rendering (that's L2/L3).
 */

import { EventEmitter } from 'node:events'
import { describe, it, expect, vi } from 'vitest'
import { ConsoleAttachBridge } from './ConsoleAttachBridge.js'
import { DETACH_CTRL_RBRACKET } from './keys.js'
import type { AttachClient, ConsoleController } from './types.js'

/** In-memory fake of the supervisor client. Records calls; lets a test push data/exit. */
class FakeClient implements AttachClient {
  sent: string[] = []
  resizes: Array<[number, number]> = []
  killed = false
  private dataCb?: (chunk: string) => void
  private exitCb?: (code: number) => void
  hasReturns = true
  captureAnsi = 'ANSI_SCREEN'
  supportsResize: boolean

  constructor(opts: { supportsResize?: boolean } = {}) {
    this.supportsResize = opts.supportsResize ?? false
    if (this.supportsResize) {
      // define resize only when supported → exercises feature detection
      ;(this as AttachClient).resize = async (_n, c, r) => {
        this.resizes.push([c, r])
      }
    }
  }

  async has() {
    return this.hasReturns
  }
  async capture() {
    return { content: 'PLAIN', ansi: this.captureAnsi }
  }
  async subscribe(
    _name: string,
    onData: (chunk: string) => void,
    onExit?: (code: number) => void,
  ) {
    this.dataCb = onData
    this.exitCb = onExit
  }
  async sendText(_name: string, text: string) {
    this.sent.push(text)
  }
  // test drivers
  pushData(chunk: string) {
    this.dataCb?.(chunk)
  }
  pushExit(code = 0) {
    this.exitCb?.(code)
  }
}

class FakeConsole implements ConsoleController {
  entered = 0
  restored = 0
  cols = 80
  rows = 24
  private resizeCb?: () => void
  enterRaw() {
    this.entered++
  }
  restore() {
    this.restored++
  }
  size() {
    return { cols: this.cols, rows: this.rows }
  }
  onResize(cb: () => void) {
    this.resizeCb = cb
    return () => {
      this.resizeCb = undefined
    }
  }
  fireResize(cols: number, rows: number) {
    this.cols = cols
    this.rows = rows
    this.resizeCb?.()
  }
  get hasResizeListener() {
    return this.resizeCb !== undefined
  }
}

/** stdin fake — EventEmitter with the on/off shape the bridge uses. */
class FakeStdin extends EventEmitter {
  type(text: string) {
    this.emit('data', Buffer.from(text, 'utf8'))
  }
  typeBytes(...bytes: number[]) {
    this.emit('data', Buffer.from(bytes))
  }
}

class FakeStdout {
  buf = ''
  write(chunk: string) {
    this.buf += chunk
  }
}

function make(opts: { supportsResize?: boolean; title?: string } = {}) {
  const client = new FakeClient(opts)
  const console = new FakeConsole()
  const stdin = new FakeStdin()
  const stdout = new FakeStdout()
  const logs: string[] = []
  const bridge = new ConsoleAttachBridge({
    client,
    name: 'ist--t',
    stdin: stdin as never,
    stdout,
    console,
    log: (m) => logs.push(m),
    title: opts.title,
  })
  return { client, console, stdin, stdout, logs, bridge }
}

const tick = () => new Promise((r) => setTimeout(r, 5))

describe('ConsoleAttachBridge', () => {
  it('paints current screen (capture ansi) on attach, then streams live output', async () => {
    const { client, stdout, bridge } = make()
    const run = bridge.run()
    await tick()
    // painted: clear+home then the ANSI capture
    expect(stdout.buf).toContain('ANSI_SCREEN')
    expect(stdout.buf).toContain('\x1b[2J')
    // live stream tees to stdout
    client.pushData('LIVE_1')
    expect(stdout.buf).toContain('LIVE_1')
    client.pushExit(0)
    await expect(run).resolves.toBe('session-exit')
  })

  it('forwards raw keystrokes verbatim via sendText', async () => {
    const { client, stdin, bridge } = make()
    const run = bridge.run()
    await tick()
    stdin.type('echo hi\r')
    stdin.typeBytes(0x1b, 0x5b, 0x41) // Up arrow ESC [ A
    await tick()
    expect(client.sent[0]).toBe('echo hi\r')
    expect(Buffer.from(client.sent[1], 'utf8')).toEqual(Buffer.from([0x1b, 0x5b, 0x41]))
    client.pushExit()
    await run
  })

  it('F2: forwards stdin input even when the output subscribe never resolves (input NOT gated on output)', async () => {
    // Simulates a slow/stalled daemon output stream: subscribe() hangs forever, so the screen is
    // painted (capture) but live output never starts. Input MUST still reach the pty. On the old
    // ordering (input wired after `await subscribe`) client.sent would stay empty → read-only.
    const { client, stdin, stdout, bridge } = make()
    ;(client as unknown as { subscribe: () => Promise<void> }).subscribe = () =>
      new Promise<void>(() => {
        /* never resolves */
      })
    void bridge.run()
    await tick()
    expect(stdout.buf).toContain('ANSI_SCREEN') // screen still painted
    stdin.type('echo hi\r')
    stdin.typeBytes(0x1b, 0x5b, 0x41) // Up arrow — raw VT sequence
    await tick()
    expect(client.sent[0]).toBe('echo hi\r') // input reached sendText despite hung output stream
    expect(Buffer.from(client.sent[1], 'utf8')).toEqual(Buffer.from([0x1b, 0x5b, 0x41]))
    stdin.typeBytes(DETACH_CTRL_RBRACKET) // detach still works with a hung subscribe
  })

  it('F1: rewrites the child CLI\'s OSC title to the session name in relayed output', async () => {
    const { client, stdout, bridge } = make()
    const run = bridge.run()
    await tick()
    // child (e.g. claude) sets its own tab title — must be rewritten to the session name
    client.pushData('before\x1b]0;✽ Claude Code\x07after')
    expect(stdout.buf).toContain('\x1b]0;t\x07') // tab forced to the session name (ist-- prefix stripped)
    expect(stdout.buf).not.toContain('Claude Code') // child title dropped
    expect(stdout.buf).toContain('before')
    expect(stdout.buf).toContain('after') // non-title bytes pass through
    // OSC 2 (title-only) and OSC 1 (icon) are rewritten too
    client.pushData('\x1b]2;something\x07')
    expect(stdout.buf).not.toContain('something')
    client.pushExit()
    await run
  })

  it('F1: forces the caller-provided title (e.g. CLI badge + name) verbatim on child OSC titles', async () => {
    const { client, stdout, bridge } = make({ title: '✽ t' })
    const run = bridge.run()
    await tick()
    client.pushData('a\x1b]0;✳ Claude Code\x07b\x1b]2;x\x1b\\c')
    expect(stdout.buf).toContain('a\x1b]0;✽ t\x07b\x1b]0;✽ t\x07c')
    expect(stdout.buf).not.toContain('Claude Code')
    client.pushExit()
    await run
  })

  it('F1: strips control chars from the title; empty title falls back to the session name', async () => {
    const a = make({ title: 'evil\x07\x1b]0;x\x1b\\' })
    const runA = a.bridge.run()
    await tick()
    a.client.pushData('\x1b]0;c\x07')
    expect(a.stdout.buf).toContain('\x1b]0;evil]0;x\\\x07')
    a.client.pushExit()
    await runA
    const b = make({ title: '' })
    const runB = b.bridge.run()
    await tick()
    b.client.pushData('\x1b]0;c\x07')
    expect(b.stdout.buf).toContain('\x1b]0;t\x07')
    b.client.pushExit()
    await runB
  })

  it('detach key (Ctrl-]) ends attach WITHOUT killing, restores console, stops forwarding', async () => {
    const { client, console, stdin, bridge } = make()
    const run = bridge.run()
    await tick()
    stdin.typeBytes(DETACH_CTRL_RBRACKET)
    await expect(run).resolves.toBe('detach')
    expect(client.killed).toBe(false) // session survives
    expect(console.restored).toBe(1) // console restored
    // further input is ignored after settle
    stdin.type('should-not-forward')
    await tick()
    expect(client.sent).toHaveLength(0)
  })

  it('detach byte inside a multi-byte paste is still caught', async () => {
    const { stdin, bridge } = make()
    const run = bridge.run()
    await tick()
    stdin.typeBytes(0x61, DETACH_CTRL_RBRACKET, 0x62) // a <detach> b
    await expect(run).resolves.toBe('detach')
  })

  it('session exit tears down and restores console', async () => {
    const { client, console, bridge } = make()
    const run = bridge.run()
    await tick()
    client.pushExit(0)
    await expect(run).resolves.toBe('session-exit')
    expect(console.restored).toBe(1)
  })

  it('rejects attach to a missing session BEFORE changing console mode', async () => {
    const { client, console, bridge, logs } = make()
    client.hasReturns = false
    const reason = await bridge.run()
    expect(reason).toBe('error')
    expect(console.entered).toBe(0) // never touched the console
    expect(console.restored).toBe(0)
    expect(logs.join(' ')).toContain('session not found')
  })

  it('propagates resize when client supports it', async () => {
    const { client, console, bridge } = make({ supportsResize: true })
    const run = bridge.run()
    await tick()
    console.fireResize(120, 40)
    await tick()
    // [initial sync at attach (80×24 fake default), then the resize event]
    expect(client.resizes).toEqual([
      [80, 24],
      [120, 40],
    ])
    client.pushExit()
    await run
  })

  it('initial size sync: sends the console size exactly once, before the capture-paint', async () => {
    const client = new FakeClient({ supportsResize: true })
    const order: string[] = []
    const origResize = client.resize!.bind(client)
    client.resize = async (n, c, r) => {
      order.push(`resize ${c}x${r}`)
      await origResize(n, c, r)
    }
    const origCapture = client.capture.bind(client)
    client.capture = async () => {
      order.push('capture')
      return origCapture()
    }
    const console = new FakeConsole()
    console.cols = 137
    console.rows = 13
    const bridge = new ConsoleAttachBridge({
      client,
      name: 'ist--t',
      stdin: new FakeStdin() as never,
      stdout: new FakeStdout(),
      console,
      log: () => {},
    })
    const run = bridge.run()
    await tick()
    expect(client.resizes).toEqual([[137, 13]]) // exactly one, at the caller's geometry
    expect(order).toEqual(['resize 137x13', 'capture'])
    client.pushExit()
    await expect(run).resolves.toBe('session-exit')
  })

  it('initial size sync failure is logged and attach continues', async () => {
    const { client, bridge, logs, stdout } = make({ supportsResize: true })
    client.resize = async () => {
      throw new Error('boom')
    }
    const run = bridge.run()
    await tick()
    expect(logs.join(' ')).toContain('initial resize failed: boom')
    expect(stdout.buf).toContain('ANSI_SCREEN') // paint still happened
    client.pushExit()
    await expect(run).resolves.toBe('session-exit')
  })

  it('no resize op: attach start sends nothing and does NOT warn (warning reserved for resize events)', async () => {
    const { bridge, logs, client } = make({ supportsResize: false })
    const run = bridge.run()
    await tick()
    expect(logs.filter((l) => l.includes('resize ignored'))).toHaveLength(0)
    client.pushExit()
    await expect(run).resolves.toBe('session-exit')
  })

  it('resize with no wire op: warns once, no throw, attach continues', async () => {
    const { console, bridge, logs, client } = make({ supportsResize: false })
    const run = bridge.run()
    await tick()
    console.fireResize(120, 40)
    console.fireResize(130, 45)
    await tick()
    const warnings = logs.filter((l) => l.includes('resize ignored'))
    expect(warnings).toHaveLength(1) // warn ONCE, not per drag event
    client.pushExit()
    await expect(run).resolves.toBe('session-exit')
  })

  it('removes the stdin + resize listeners on teardown', async () => {
    const { console, stdin, bridge, client } = make()
    const run = bridge.run()
    await tick()
    expect(stdin.listenerCount('data')).toBe(1)
    expect(console.hasResizeListener).toBe(true)
    client.pushExit()
    await run
    expect(stdin.listenerCount('data')).toBe(0)
    expect(console.hasResizeListener).toBe(false)
  })

  it('settles exactly once (exit after detach is ignored)', async () => {
    const { client, console, stdin, bridge } = make()
    const run = bridge.run()
    await tick()
    stdin.typeBytes(DETACH_CTRL_RBRACKET)
    const reason = await run
    client.pushExit(0) // late exit must not double-settle / double-restore
    await tick()
    expect(reason).toBe('detach')
    expect(console.restored).toBe(1)
  })

  it('sendText failure settles as error and restores console', async () => {
    const { client, console, stdin, bridge } = make()
    vi.spyOn(client, 'sendText').mockRejectedValueOnce(new Error('pipe broke'))
    const run = bridge.run()
    await tick()
    stdin.type('x')
    await expect(run).resolves.toBe('error')
    expect(console.restored).toBe(1)
  })
})
