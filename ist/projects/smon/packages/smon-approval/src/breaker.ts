/**
 * ApprovalBreaker — runaway guard, redesigned (passbook design v2 §12).
 *
 * The old breaker (3 approvals / 30 s per session → 300 s silent stop) tripped
 * on normal work (an analysis job approving many DIFFERENT reads). It now trips
 * only on runaway shapes:
 *
 *   repeat  the SAME signature approved ≥ repeat.n times within repeat.windowMs
 *           → OPEN for that signature only (other commands keep flowing)
 *   effect  input sent but the prompt did not go away, effect.n times in a row
 *           → OPEN for the session
 *   rate    more than rate.n approvals (any signature) within rate.windowMs
 *           → OPEN for the session (a ceiling for extreme cases only)
 *
 * An OPEN state is reported with `notify: true` exactly once (the caller
 * escalates once; never a silent skip). After `halfOpenMs` one probe is let
 * through; if the same condition trips again the state re-opens for twice as
 * long (≤ maxOpenMs). `reset(session)` clears everything (manager/owner).
 * Pure; clock passed in.
 */

export interface BreakerConfig {
  repeat: { n: number; windowMs: number }
  effect: { n: number }
  rate: { n: number; windowMs: number }
  halfOpenMs: number
  maxOpenMs: number
}

export const DEFAULT_BREAKER: BreakerConfig = {
  repeat: { n: 3, windowMs: 120_000 },
  effect: { n: 2 },
  rate: { n: 40, windowMs: 60_000 },
  halfOpenMs: 60_000,
  maxOpenMs: 600_000,
}

export type BreakerKind = 'repeat' | 'effect' | 'rate'

export type BreakerCheck =
  | { ok: true; probe?: boolean }
  | { ok: false; kind: BreakerKind; scope: 'signature' | 'session'; retryInMs: number; notify: boolean; count: number }

interface OpenState {
  kind: BreakerKind
  openedAt: number
  durationMs: number
  notified: boolean
  /** Time a half-open probe was let through. */
  probeAt?: number
  count: number
}

interface SessionState {
  fires: Array<{ t: number; sig: string }>
  noEffect: number
  open: Map<string, OpenState> // key: 'session' | `sig:<sig>`
}

export class ApprovalBreaker {
  readonly config: BreakerConfig
  private sessions = new Map<string, SessionState>()

  constructor(config: Partial<BreakerConfig> = {}) {
    this.config = {
      ...DEFAULT_BREAKER,
      ...config,
      repeat: { ...DEFAULT_BREAKER.repeat, ...config.repeat },
      effect: { ...DEFAULT_BREAKER.effect, ...config.effect },
      rate: { ...DEFAULT_BREAKER.rate, ...config.rate },
    }
  }

  private st(session: string): SessionState {
    let s = this.sessions.get(session)
    if (!s) { s = { fires: [], noEffect: 0, open: new Map() }; this.sessions.set(session, s) }
    return s
  }

  /** May an approval for `sig` be fired now? (Call right before firing.) */
  check(session: string, sig: string, now: number): BreakerCheck {
    const s = this.st(session)
    s.fires = s.fires.filter((f) => now - f.t < Math.max(this.config.repeat.windowMs, this.config.rate.windowMs))

    // existing open states (session-wide first)
    for (const key of ['session', `sig:${sig}`]) {
      const o = s.open.get(key)
      if (!o) continue
      const r = this.openState(s, key, o, now)
      if (r) return r
    }

    // new trips
    const c = this.config
    const same = s.fires.filter((f) => f.sig === sig && now - f.t < c.repeat.windowMs).length
    if (same >= c.repeat.n) return this.trip(s, `sig:${sig}`, 'repeat', now, same)
    const all = s.fires.filter((f) => now - f.t < c.rate.windowMs).length
    if (all >= c.rate.n) return this.trip(s, 'session', 'rate', now, all)
    if (s.noEffect >= c.effect.n) return this.trip(s, 'session', 'effect', now, s.noEffect)
    return { ok: true }
  }

  /** An approval for `sig` was fired. */
  record(session: string, sig: string, now: number): void {
    this.st(session).fires.push({ t: now, sig })
  }

  /** The prompt went away after input (resets the effect counter). */
  effective(session: string): void {
    this.st(session).noEffect = 0
  }

  /** Input was sent but the same prompt is still there. */
  noEffect(session: string): void {
    this.st(session).noEffect++
  }

  reset(session: string): void {
    this.sessions.delete(session)
  }

  /**
   * Side-effect-free: is `sig` (or the whole session) inside an OPEN period
   * right now? (No probe is consumed, nothing trips.) For early skips.
   */
  peek(session: string, sig: string, now: number): { kind: BreakerKind; scope: 'signature' | 'session'; retryInMs: number } | null {
    const s = this.sessions.get(session)
    if (!s) return null
    for (const key of ['session', `sig:${sig}`]) {
      const o = s.open.get(key)
      if (o && now - o.openedAt < o.durationMs) {
        return { kind: o.kind, scope: key === 'session' ? 'session' : 'signature', retryInMs: o.durationMs - (now - o.openedAt) }
      }
    }
    return null
  }

  isOpen(session: string, now: number): boolean {
    const s = this.sessions.get(session)
    if (!s) return false
    for (const o of s.open.values()) if (now - o.openedAt < o.durationMs) return true
    return false
  }

  private trip(s: SessionState, key: string, kind: BreakerKind, now: number, count: number): BreakerCheck {
    const prev = s.open.get(key)
    // re-trip after a half-open probe → double the open time
    const durationMs = prev?.probeAt !== undefined
      ? Math.min(prev.durationMs * 2, this.config.maxOpenMs)
      : this.config.halfOpenMs
    const o: OpenState = { kind, openedAt: now, durationMs, notified: true, count }
    s.open.set(key, o)
    if (key.startsWith('sig:')) s.fires = s.fires.filter((f) => `sig:${f.sig}` !== key)
    else { s.fires = []; s.noEffect = 0 }
    return { ok: false, kind, scope: key === 'session' ? 'session' : 'signature', retryInMs: durationMs, notify: true, count }
  }

  private openState(s: SessionState, key: string, o: OpenState, now: number): BreakerCheck | null {
    const scope = key === 'session' ? 'session' : 'signature'
    if (now - o.openedAt < o.durationMs) {
      return { ok: false, kind: o.kind, scope, retryInMs: o.durationMs - (now - o.openedAt), notify: false, count: o.count }
    }
    if (o.probeAt === undefined) {
      // half-open: let one probe through; keep the state to detect a re-trip
      o.probeAt = now
      return { ok: true, probe: true }
    }
    // probe passed and the condition did not recur within its window → close
    const quiet = key === 'session' ? this.config.rate.windowMs : this.config.repeat.windowMs
    if (now - o.probeAt >= quiet) { s.open.delete(key); return null }
    // still in the probe window: the trip check below decides (re-trip doubles)
    const sig = key.startsWith('sig:') ? key.slice(4) : null
    if (sig !== null) {
      const same = s.fires.filter((f) => f.sig === sig && f.t >= o.probeAt!).length
      if (same >= 1) return this.trip(s, key, o.kind, now, same + 1)
    } else if (o.kind === 'effect' && s.noEffect >= 1) {
      return this.trip(s, key, 'effect', now, s.noEffect)
    }
    return null
  }
}
