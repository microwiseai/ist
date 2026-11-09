/**
 * pending — one waiting episode = one pending (`pd_<8hex>`), passbook design v2 §3A.3-4.
 *
 *   PendingTracker  merges re-detections of the same window (session + window
 *                   hash) into one pending; a changed window closes the old one
 *                   and opens a new one.
 *   OncePasses      one-use pass for a [B] "approved, run it again" reply:
 *                   {session, command key, ttl, uses: 1}. A pending can issue at
 *                   most one (a second retry escalates — loop cut-off).
 *
 * Pure, in-memory, clock injected. Persistence (pass-once.json, ledger) is the
 * caller's job via toJSON/fromJSON.
 */
import { randomBytes } from 'crypto'

export interface Pending {
  id: string
  session: string
  hash: string
  openedAt: number
  lastSeen: number
  /** Detections merged into this pending (1 = first). */
  seen: number
  closedAt?: number
  closeReason?: string
}

export interface ObserveResult {
  pending: Pending
  /** true when this detection opened a new pending (→ notify / judge once). */
  isNew: boolean
  /** A pending this detection replaced (window changed), if any. */
  replaced?: Pending
}

export function newPendingId(rand: () => string = () => randomBytes(4).toString('hex')): string {
  return `pd_${rand()}`
}

export class PendingTracker {
  private open = new Map<string, Pending>() // session → open pending
  private byId = new Map<string, Pending>()
  private readonly now: () => number
  private readonly newId: () => string
  private readonly keepClosedMs: number

  constructor(opts: { now?: () => number; newId?: () => string; keepClosedMs?: number } = {}) {
    this.now = opts.now ?? Date.now
    this.newId = opts.newId ?? (() => newPendingId())
    this.keepClosedMs = opts.keepClosedMs ?? 3_600_000
  }

  /** A waiting screen with window `hash` was detected on `session`. */
  observe(session: string, hash: string): ObserveResult {
    const t = this.now()
    const cur = this.open.get(session)
    if (cur && cur.hash === hash) {
      cur.seen++
      cur.lastSeen = t
      return { pending: cur, isNew: false }
    }
    let replaced: Pending | undefined
    if (cur) replaced = this.closeOpen(session, 'window-changed')
    const p: Pending = { id: this.newId(), session, hash, openedAt: t, lastSeen: t, seen: 1 }
    this.open.set(session, p)
    this.byId.set(p.id, p)
    this.prune(t)
    return { pending: p, isNew: true, ...(replaced ? { replaced } : {}) }
  }

  /** The session stopped waiting (prompt gone / answered). */
  close(session: string, reason = 'closed'): Pending | undefined {
    return this.closeOpen(session, reason)
  }

  openFor(session: string): Pending | undefined {
    return this.open.get(session)
  }

  get(id: string): Pending | undefined {
    return this.byId.get(id)
  }

  private closeOpen(session: string, reason: string): Pending | undefined {
    const p = this.open.get(session)
    if (!p) return undefined
    p.closedAt = this.now()
    p.closeReason = reason
    this.open.delete(session)
    return p
  }

  private prune(t: number): void {
    for (const [id, p] of this.byId) {
      if (p.closedAt !== undefined && t - p.closedAt > this.keepClosedMs) this.byId.delete(id)
    }
  }
}

// ─── one-use pass ────────────────────────────────────────────

export interface OncePass {
  session: string
  /** Normalized command key (commandKey). */
  key: string
  expiresAt: number
  /** Pending it was issued for. */
  from: string
  by: string
  usedAt?: number
}

/**
 * Normalized command key for a one-use pass: whitespace collapsed, trimmed.
 * TODO(P4): command-analyzer structural normalization.
 */
export function commandKey(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

export const ONCE_TTL_MS = 10 * 60_000

export class OncePasses {
  private passes: OncePass[] = []
  private readonly now: () => number

  constructor(opts: { now?: () => number; initial?: OncePass[] } = {}) {
    this.now = opts.now ?? Date.now
    if (opts.initial) this.passes = opts.initial.map((p) => ({ ...p }))
  }

  /**
   * Issue a one-use pass for `pending`. Refused (null) when that pending already
   * issued one — a second retry of the same question goes to a human.
   */
  issue(p: { session: string; command: string; from: string; by: string; ttlMs?: number }): OncePass | null {
    if (this.passes.some((x) => x.from === p.from)) return null
    const pass: OncePass = {
      session: p.session,
      key: commandKey(p.command),
      expiresAt: this.now() + (p.ttlMs ?? ONCE_TTL_MS),
      from: p.from,
      by: p.by,
    }
    this.passes.push(pass)
    return pass
  }

  /** Consume a matching unused, unexpired pass (→ the gate treats the command as pass). */
  consume(session: string, command: string): OncePass | null {
    const t = this.now()
    const key = commandKey(command)
    const p = this.passes.find((x) => x.session === session && x.key === key && x.usedAt === undefined && x.expiresAt > t)
    if (!p) return null
    p.usedAt = t
    return p
  }

  /** Drop used / expired passes older than `keepMs` (default 1h). */
  prune(keepMs = 3_600_000): void {
    const t = this.now()
    this.passes = this.passes.filter((x) => (x.usedAt ?? x.expiresAt) > t - keepMs)
  }

  toJSON(): OncePass[] {
    return this.passes.map((p) => ({ ...p }))
  }
}
