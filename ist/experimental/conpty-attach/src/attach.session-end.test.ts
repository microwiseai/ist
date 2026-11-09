/**
 * 0.2: session end (E2), router reconnect (P3) and detach notice (A4) in the bridge.
 */
import { EventEmitter } from 'node:events'
import { describe, it, expect } from 'vitest'
import { ConsoleAttachBridge } from './ConsoleAttachBridge.js'
import { DETACH_CTRL_RBRACKET } from './keys.js'
import type { AttachClient } from './types.js'

const gone = () => Object.assign(new Error('session not found: ist--t'), { code: 'SessionNotFoundError' })
const lost = () => Object.assign(new Error('PipeClient connection closed'), { code: 'ConnectionClosed' })

class Fake implements AttachClient {
  sent: string[] = []
  resizes = 0
  subscribes = 0
  closed = false
  hasReturns = true
  subscribeErr?: Error
  resizeErr?: Error
  screen = 'SCREEN'
  dataCb?: (c: string) => void
  exitCb?: (c: number) => void
  closeCbs: Array<() => void> = []
  async has() {
    return this.hasReturns
  }
  async capture() {
    return { content: this.screen, ansi: this.screen }
  }
  async subscribe(_n: string, d: (c: string) => void, e?: (c: number) => void) {
    this.subscribes++
    if (this.subscribeErr) throw this.subscribeErr
    this.dataCb = d
    this.exitCb = e
  }
  async sendText(_n: string, t: string) {
    this.sent.push(t)
  }
  async resize() {
    this.resizes++
    if (this.resizeErr) throw this.resizeErr
  }
  onClose(cb: () => void) {
    this.closeCbs.push(cb)
    return () => (this.closeCbs = this.closeCbs.filter((f) => f !== cb))
  }
  close() {
    this.closed = true
  }
  lose() {
    this.closeCbs.forEach((f) => f())
  }
}

function make(client: Fake, extra: Partial<ConstructorParameters<typeof ConsoleAttachBridge>[0]> = {}) {
  const stdin = new EventEmitter() as EventEmitter & { type(t: string): void }
  stdin.type = (t: string) => stdin.emit('data', Buffer.from(t))
  const stdout = { buf: '', write(c: string) { this.buf += c } }
  let resizeCb: (() => void) | undefined
  const console = {
    restored: 0,
    enterRaw() {},
    restore() { this.restored++ },
    size: () => ({ cols: 100, rows: 30 }),
    onResize(cb: () => void) { resizeCb = cb; return () => (resizeCb = undefined) },
  }
  const logs: string[] = []
  const bridge = new ConsoleAttachBridge({ client, name: 'ist--t', stdin: stdin as never, stdout, console, log: (m) => logs.push(m), ...extra })
  return { bridge, stdin, stdout, logs, console, fireResize: () => resizeCb?.() }
}
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms))

describe('E2 session end', () => {
  it('exit push → [session exited] on a fresh bottom line, not "ended before attach"', async () => {
    const c = new Fake()
    const { bridge, stdout } = make(c)
    const run = bridge.run()
    await tick()
    c.exitCb!(0)
    await expect(run).resolves.toBe('session-exit')
    expect(stdout.buf.endsWith('\x1b[0m\x1b[30;1H\r\n[session exited]\r\n')).toBe(true)
    expect(bridge.endedBeforeAttach).toBe(false)
  })

  it('subscribe finds the session gone → session-exit + endedBeforeAttach', async () => {
    const c = new Fake()
    c.subscribeErr = gone()
    const { bridge, stdout } = make(c)
    await expect(bridge.run()).resolves.toBe('session-exit')
    expect(bridge.endedBeforeAttach).toBe(true)
    expect(stdout.buf).toContain('[session exited]')
  })

  it('resize on a dead session ends the attach instead of logging "resize failed" per event', async () => {
    const c = new Fake()
    const { bridge, logs, fireResize } = make(c)
    const run = bridge.run()
    await tick()
    c.resizeErr = new Error('Cannot resize a pty that has already exited')
    fireResize()
    await expect(run).resolves.toBe('session-exit')
    fireResize()
    expect(logs.filter((l) => /resize failed/.test(l))).toEqual([])
  })

  it('resize failing on a live session → logged once, then resize disabled', async () => {
    const c = new Fake()
    const { bridge, logs, fireResize } = make(c)
    const run = bridge.run()
    await tick()
    c.resizeErr = new Error('boom')
    fireResize()
    await tick()
    fireResize()
    fireResize()
    await tick()
    expect(c.resizes).toBe(2) // initial + the first failing one
    expect(logs.filter((l) => /resize failed/.test(l)).length).toBe(1)
    c.exitCb!(0)
    await run
  })

  it('sendText on a gone session → session-exit (not error)', async () => {
    const c = new Fake()
    c.sendText = async () => {
      throw gone()
    }
    const { bridge, stdin } = make(c)
    const run = bridge.run()
    await tick()
    stdin.type('x')
    await expect(run).resolves.toBe('session-exit')
  })
})

describe('missing session', () => {
  it('has() false → notFound, console untouched, no notice', async () => {
    const c = new Fake()
    c.hasReturns = false
    const { bridge, stdout, console } = make(c)
    await expect(bridge.run()).resolves.toBe('error')
    expect(bridge.notFound).toBe(true)
    expect(console.restored).toBe(0)
    expect(stdout.buf).toBe('')
  })
})

describe('A4 detach notice', () => {
  it('detach → [detached from t] on a fresh bottom line', async () => {
    const c = new Fake()
    const { bridge, stdin, stdout } = make(c)
    const run = bridge.run()
    await tick()
    stdin.emit('data', Buffer.from([DETACH_CTRL_RBRACKET]))
    await expect(run).resolves.toBe('detach')
    expect(stdout.buf.endsWith('\x1b[30;1H\r\n[detached from t]\r\n')).toBe(true)
  })
})

describe('P3 reconnect after router restart', () => {
  it('lost → reconnect, repaint, re-subscribe; typed keys during the gap are delivered', async () => {
    const c1 = new Fake()
    const c2 = new Fake()
    c2.screen = 'AFTER'
    let attempts = 0
    const { bridge, stdin, stdout } = make(c1, {
      reconnectIntervalMs: 5,
      reconnect: async () => {
        if (++attempts < 3) throw new Error('ENOENT')
        return c2
      },
    })
    const run = bridge.run()
    await tick()
    c1.lose()
    stdin.type('k')
    await tick(60)
    expect(attempts).toBe(3)
    expect(c1.closed).toBe(true)
    expect(c2.subscribes).toBe(1)
    expect(stdout.buf).toContain('AFTER')
    expect(c2.sent).toEqual(['k'])
    c1.dataCb!('STALE')
    c2.dataCb!('LIVE2')
    expect(stdout.buf).not.toContain('STALE')
    expect(stdout.buf).toContain('LIVE2')
    c2.exitCb!(0)
    await expect(run).resolves.toBe('session-exit')
    expect(bridge.endedBeforeAttach).toBe(false)
  })

  it('session gone after the restart → session-exit', async () => {
    const c1 = new Fake()
    const c2 = new Fake()
    c2.hasReturns = false
    const { bridge } = make(c1, { reconnect: async () => c2 })
    const run = bridge.run()
    await tick()
    c1.lose()
    await expect(run).resolves.toBe('session-exit')
    expect(c2.closed).toBe(true)
  })

  it('no reconnect factory → error; reconnect timeout → error', async () => {
    const c1 = new Fake()
    const a = make(c1)
    const run = a.bridge.run()
    await tick()
    c1.lose()
    await expect(run).resolves.toBe('error')

    const c3 = new Fake()
    const b = make(c3, { reconnectTimeoutMs: 30, reconnectIntervalMs: 5, reconnect: async () => { throw lost() } })
    const run2 = b.bridge.run()
    await tick()
    c3.lose()
    await expect(run2).resolves.toBe('error')
    expect(b.logs.some((l) => /reconnect failed/.test(l))).toBe(true)
  })
})

describe('A6 bare LF → ESC D (IND)', () => {
  it('bare LF becomes ESC D; CR+LF kept, also across a chunk boundary and at chunk start', async () => {
    const c = new Fake()
    const { bridge, stdout } = make(c, { bareLfAsIndex: true })
    const run = bridge.run()
    await tick()
    const mark = stdout.buf.length
    c.dataCb!('112\nInterrupted')
    c.dataCb!('a\r\nb\r')
    c.dataCb!('\nc')
    c.dataCb!('\r\nd\n')
    expect(stdout.buf.slice(mark)).toBe('112\x1bDInterrupteda\r\nb\r\nc\r\nd\x1bD')
    c.exitCb!(0)
    await run
  })

  it('off → bytes untouched; the paint uses CR+LF either way', async () => {
    const c = new Fake()
    c.screen = 'r1\nr2'
    const { bridge, stdout } = make(c, { bareLfAsIndex: false })
    const run = bridge.run()
    await tick()
    expect(stdout.buf).toContain('r1\r\nr2')
    const mark = stdout.buf.length
    c.dataCb!('x\ny')
    expect(stdout.buf.slice(mark)).toBe('x\ny')
    c.exitCb!(0)
    await run
  })
})
