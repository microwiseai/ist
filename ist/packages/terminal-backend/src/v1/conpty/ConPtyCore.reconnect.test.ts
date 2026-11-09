/**
 * W-A A1 — connection loss → reconnect (fake transport, no supervisor/pty).
 * Pins: a drop ends in-flight calls at once (ServerUnavailable, not a timeout), the wire is
 * forgotten and the next call reconnects + re-runs hello (capabilities re-evaluated); read-only
 * queries retry once, input is never resent; a lost connection is never read as "no session";
 * a raw watch ends with onError. Both close signals: wire.onClose and a PipeClient-style socket.
 */
import { describe, expect, it } from 'vitest'
import { EventEmitter } from 'events'
import { ConPtyCore } from './ConPtyCore.js'
import { fakeWire, type FakeWire } from './fakeWire.testutil.js'
import { CapabilityUnsupportedError, ServerUnavailableError, TimeoutError } from '../errors.js'

type Droppable = FakeWire & { drop(): void }

/** fakeWire + onClose (the future PipeClient signal). */
function withOnClose(w: FakeWire): Droppable {
  const cbs: Array<(e?: Error) => void> = []
  return Object.assign(w, {
    onClose(cb: (e?: Error) => void) {
      cbs.push(cb)
    },
    drop() {
      for (const cb of cbs) cb(new Error('EOF'))
    },
  })
}
/** fakeWire + a `socket` emitter only (PipeClient ≤0.4.0-beta.0). */
function withSocket(w: FakeWire): Droppable {
  const socket = new EventEmitter()
  return Object.assign(w, { socket, drop: () => socket.emit('close', true) })
}
/** Make one wire method hang until the wire is dropped. */
function hang(w: FakeWire, op: 'has' | 'list' | 'sendText' | 'capture'): void {
  ;(w as unknown as Record<string, unknown>)[op] = (...args: unknown[]) => {
    w.calls.push([`${op}:hung`, ...args])
    return new Promise(() => {})
  }
}
/** A transport handing out the given wires in order (the last one repeats). */
function seq(...ws: FakeWire[]): () => Promise<FakeWire> {
  let i = 0
  return async () => ws[Math.min(i++, ws.length - 1)]
}
const reject = (p: Promise<unknown>) => p.then(() => undefined, (e) => e)
const tick = () => new Promise((r) => setTimeout(r, 10))
const S = 'ist--s1'
function seed(w: FakeWire): FakeWire {
  w.sessions.set(S, { name: S, pid: 1, screen: 'hello', input: [] })
  return w
}

describe.each([
  ['onClose', withOnClose],
  ['socket close', withSocket],
])('ConPtyCore — connection loss via %s', (_label, wrap) => {
  it('ends an in-flight input call at once and does NOT resend it; the next call reconnects', async () => {
    const w1 = wrap(seed(fakeWire()))
    const w2 = seed(fakeWire())
    hang(w1, 'sendText')
    const b = new ConPtyCore({ transport: seq(w1, w2), timeouts: { input: 5000 } })
    await b.connect()
    const p = reject(b.pasteText('s1', 'line1\nline2'))
    await tick()
    const t0 = Date.now()
    w1.drop()
    const e = await p
    expect(e).toBeInstanceOf(ServerUnavailableError)
    expect(e).not.toBeInstanceOf(TimeoutError)
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(w1.closed).toBe(true)
    expect(w2.calls.some(([op]) => op === 'sendText')).toBe(false) // never resent
    expect(b.version).toMatch(/not connected/)
    // a later call works on the fresh wire, after a fresh hello
    await b.typeText('s1', 'x')
    expect(w2.calls[0]).toEqual(['hello'])
    expect(w2.sessions.get(S)!.input).toEqual(['x'])
  })

  it('read-only queries retry once on the fresh wire (has / list / capture)', async () => {
    for (const op of ['has', 'list', 'capture'] as const) {
      const w1 = wrap(seed(fakeWire()))
      const w2 = seed(fakeWire())
      hang(w1, op)
      const b = new ConPtyCore({ transport: seq(w1, w2) })
      await b.connect()
      const p =
        op === 'has' ? b.hasSession('s1') : op === 'list' ? b.listSessions().then((l) => l.map((d) => d.name)) : b.capture('s1').then((c) => c.text)
      await tick()
      w1.drop()
      expect(await p).toEqual(op === 'has' ? true : op === 'list' ? ['s1'] : 'hello')
      expect(w2.calls.map(([o]) => o)).toEqual(['hello', op])
    }
  })

  it('a loss is never read as "no session": lost twice → throws instead of false / [] / not-found', async () => {
    const w1 = wrap(seed(fakeWire()))
    const w2 = wrap(seed(fakeWire()))
    const w3 = seed(fakeWire())
    hang(w1, 'has')
    hang(w2, 'has')
    const b = new ConPtyCore({ transport: seq(w1, w2, w3) })
    await b.connect()
    const p = reject(b.hasSession('s1'))
    await tick()
    w1.drop()
    await tick()
    w2.drop()
    expect(await p).toBeInstanceOf(ServerUnavailableError)
    expect(await b.hasSession('s1')).toBe(true) // and it recovers on the next call
  })

  it('capabilities are re-evaluated from the new hello (a downgraded daemon refuses before sending)', async () => {
    const w1 = wrap(seed(fakeWire()))
    const w2 = seed(fakeWire({ protocol: 0 }))
    const b = new ConPtyCore({ transport: seq(w1, w2) })
    await b.connect()
    expect(b.capabilities().input.bracketedPaste).toBe(true)
    w1.drop()
    expect(b.capabilities().input.bracketedPaste).toBe(false) // fail-closed while disconnected
    expect(await reject(b.pasteText('s1', 'x'))).toBeInstanceOf(CapabilityUnsupportedError)
    expect(w2.calls[0]).toEqual(['hello'])
    expect(w2.calls.some(([op]) => op === 'sendText')).toBe(false)
  })

  it('a raw watch ends with onError (ServerUnavailable) — no silent stop, no auto-resubscribe', async () => {
    const w1 = wrap(seed(fakeWire()))
    const w2 = seed(fakeWire())
    const b = new ConPtyCore({ transport: seq(w1, w2) })
    await b.connect()
    const errors: Error[] = []
    const got: string[] = []
    const h = b.watch('s1', (c) => got.push(c), { mode: 'raw', onError: (e) => errors.push(e) })
    await tick()
    w1.emit(S, 'a')
    w1.drop()
    w1.emit(S, 'late') // nothing after the loss
    expect(got).toEqual(['a'])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(ServerUnavailableError)
    h.stop()
    expect(w2.calls).toEqual([])
  })

  it('a screen watch rides through one drop (capture retries) and keeps polling', async () => {
    const w1 = wrap(seed(fakeWire()))
    const w2 = seed(fakeWire())
    const b = new ConPtyCore({ transport: seq(w1, w2) })
    await b.connect()
    const errors: Error[] = []
    const got: string[] = []
    const h = b.watch('s1', (c) => got.push(c), { mode: 'screen', intervalMs: 20, onError: (e) => errors.push(e) })
    await tick()
    w1.drop()
    w2.sessions.get(S)!.screen = 'after'
    await new Promise((r) => setTimeout(r, 80))
    h.stop()
    expect(errors).toEqual([])
    expect(got).toEqual(['hello', 'after'])
  })
})

describe('ConPtyCore — transport errors without a close signal', () => {
  it('EPIPE / "PipeClient not connected" forget the wire; queries retry, input does not', async () => {
    const w1 = seed(fakeWire())
    const w2 = seed(fakeWire())
    w1.has = async () => {
      throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
    }
    w1.send = () => {
      throw new Error('PipeClient not connected') // PipeClient throws synchronously after close()
    }
    const b = new ConPtyCore({ transport: seq(w1, w1, w2) })
    await b.connect()
    expect(await reject(b.typeText('s1', 'x'))).toBeInstanceOf(ServerUnavailableError)
    expect(w1.closed).toBe(true)
    // forgotten: the next call dials again (w1 is handed out once more, then w2 for the retry)
    expect(await b.hasSession('s1')).toBe(true)
    expect(w2.calls.map(([o]) => o)).toEqual(['hello', 'has'])
  })

  it('supervisor ≥0.4 order: in-flight request rejects with ConnectionClosed BEFORE onClose fires', async () => {
    const w1 = withOnClose(seed(fakeWire()))
    const w2 = seed(fakeWire())
    let rejectHas!: (e: Error) => void
    w1.has = () => new Promise((_, rj) => (rejectHas = rj))
    w1.sendText = () => new Promise((_, rj) => setTimeout(() => rj(Object.assign(new Error('PipeClient connection closed'), { code: 'ConnectionClosed' })), 5))
    const b = new ConPtyCore({ transport: seq(w1, w2) })
    await b.connect()
    const has = b.hasSession('s1')
    await tick()
    rejectHas(Object.assign(new Error('PipeClient connection closed'), { code: 'ConnectionClosed' }))
    w1.drop()
    expect(await has).toBe(true) // read as a loss → retried on w2, not CommandFailed / false
    const w3 = withOnClose(seed(fakeWire()))
    const b2 = new ConPtyCore({ transport: seq(w3, seed(fakeWire())) })
    await b2.connect()
    w3.sendText = w1.sendText
    const e = await reject(b2.pasteText('s1', 'x'))
    expect(e).toBeInstanceOf(ServerUnavailableError)
  })

  it('daemon-side errors do not drop the wire', async () => {
    const w1 = seed(fakeWire())
    let dials = 0
    const b = new ConPtyCore({
      transport: async () => {
        dials++
        return w1
      },
    })
    await b.connect()
    await reject(b.typeText('nope', 'x')) // SessionNotFound from the daemon
    await b.typeText('s1', 'x')
    expect(dials).toBe(1)
    expect(w1.closed).toBe(false)
  })

  it('dispose ends in-flight calls now instead of at their timeout', async () => {
    const w1 = withOnClose(seed(fakeWire()))
    hang(w1, 'list')
    const b = new ConPtyCore({ transport: seq(w1), timeouts: { query: 5000 } })
    await b.connect()
    const p = reject(b.listSessions())
    await tick()
    await b.dispose()
    expect(await p).toBeInstanceOf(ServerUnavailableError)
  })
})
