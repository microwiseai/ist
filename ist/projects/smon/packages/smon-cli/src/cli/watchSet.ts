/**
 * Pattern-based live watch (owner design 2026-10-25).
 *
 *   explicit name (no '*') : ONE-SHOT. Must be running at registration (checked by
 *                            `smon watch` before the daemon starts). When it stops it
 *                            leaves the watch for good — a later session with the same
 *                            name is NOT picked up again.
 *   wildcard pattern       : remembered for the daemon's lifetime. Every RUNNING session
 *                            that matches is watched; a session that stops is removed
 *                            at once, a new running match is added at once. Stopped
 *                            sessions are never registered (no ~/.ist/logs expansion).
 *
 * Ownership across daemons — first registration wins: a session that matches entries
 * of several daemons belongs to the daemon whose matching entry has the earliest
 * `registeredAt` (instance file, ties → lower pid). On top of that a per-session claim
 * lock (~/.ist/smon/claims/<session>.lock, same atomic link()/takeover mechanism as
 * the self-watch lock) guarantees that two daemons never act on one session at the
 * same time — also in the moment a new session appears and several daemons see it.
 *
 * Event source: the running ist sessions (`tmux list-sessions` + the isesh registry,
 * smon-core's live-session enumeration) re-listed on EVERY poll cycle of the monitor
 * through its `sessionSource` hook. Reconcile runs inside that listing, i.e. right
 * before the monitor checks its sessions, so a stopped session is dropped in the same
 * cycle its tmux disappears and a new one is subscribed in the cycle it appears
 * (≤ one poll interval, default 1.5 s; one cheap tmux call, shared by all monitors of
 * the daemon through a short cache). No time-based grace.
 */
import { execFile, spawnSync } from 'child_process'
import { normalizeSessionName, liveIstSessions, readSessionRegistry, type RegisteredSession } from '@ist/smon-core'
import { wildcardToRegExp } from './notifyOnly.js'
import type { SmonState, SmonWatchEntries } from '../state/index.js'

// ── argument parsing ──────────────────────────────────────────────────────────

/** Split `smon watch` arguments (comma lists allowed) into explicit names and wildcard patterns. Pure. */
export function splitWatchArgs(args: string[]): { explicit: string[]; patterns: string[] } {
  const explicit: string[] = []
  const patterns: string[] = []
  for (const arg of args) {
    for (const raw of String(arg).split(',')) {
      const p = raw.trim()
      if (!p) continue
      if (p.includes('*')) {
        if (!patterns.includes(p)) patterns.push(p)
      } else {
        const s = normalizeSessionName(p)
        if (s && !explicit.includes(s)) explicit.push(s)
      }
    }
  }
  return { explicit, patterns }
}

const regexCache = new Map<string, RegExp>()
/** Does `session` match wildcard `pattern`? Same builder as the notify-only matcher. Pure. */
export function matchesPattern(session: string, pattern: string): boolean {
  let re = regexCache.get(pattern)
  if (!re) {
    re = wildcardToRegExp(pattern)
    regexCache.set(pattern, re)
  }
  return re.test(session)
}

// ── live sessions ─────────────────────────────────────────────────────────────

export interface LiveView {
  /** Running ist sessions eligible for pattern matching (approval-bot sessions excluded). */
  names: string[]
  /** Is `session` running (any ist session, approval bots included)? */
  isRunning(session: string): boolean
  /** Listing sequence number (distinct listings have distinct seq). */
  seq: number
}

/** Build a LiveView from raw tmux names + the isesh registry. Pure. */
export function buildLiveView(tmuxNames: string[], registry: RegisteredSession[], seq = 0): LiveView {
  const tmux = new Set(tmuxNames.map((s) => s.trim()).filter(Boolean))
  const names = liveIstSessions(tmuxNames, registry)
  const set = new Set(names)
  return {
    names,
    seq,
    isRunning: (s: string) => {
      const n = normalizeSessionName(s)
      return set.has(n) || tmux.has(`ist--${n}`)
    },
  }
}

// ── tmux access with strict error classification (QA fix1 HIGH-1) ────────────
//
// smon-core's listTmuxSessions maps every "error connecting to …" to [] — a
// Permission denied / File name too long / EAGAIN would read as "every session
// stopped". Here only a genuinely absent server means "none".

/** tmux failure text → 'none' (no server ⇒ zero sessions) or 'error' (unknown). Pure. */
export function classifyTmuxError(text: string, code?: string | number): 'none' | 'error' {
  if (code === 'ENOENT') return 'none' // tmux binary not installed: no sessions can exist
  const t = String(text ?? '')
  if (/no server running/i.test(t)) return 'none'
  if (/error connecting to .*\((No such file or directory|Connection refused)\)/i.test(t)) return 'none'
  return 'error'
}

/** `tmux list-sessions -F '#S'` → names; [] only when no server runs; null on any other failure. */
export function listTmuxSessionsStrict(timeoutMs = 5000): Promise<string[] | null> {
  return new Promise((resolve) => {
    try {
      execFile('tmux', ['list-sessions', '-F', '#S'], { encoding: 'utf-8', timeout: timeoutMs }, (err, stdout, stderr) => {
        if (err) {
          const text = `${stderr ?? ''} ${err.message ?? ''}`
          resolve(classifyTmuxError(text, (err as NodeJS.ErrnoException).code) === 'none' ? [] : null)
          return
        }
        resolve(String(stdout).split('\n').map((s) => s.trim()).filter(Boolean))
      })
    } catch {
      resolve(null)
    }
  })
}

/**
 * `tmux has-session -t =ist--<name>` (exact match): true = exists, false = CONFIRMED
 * missing ("can't find session" / no server), null = could not tell (any other error).
 */
export function tmuxHasSession(name: string): boolean | null {
  try {
    const r = spawnSync('tmux', ['has-session', '-t', `=ist--${normalizeSessionName(name)}`], { encoding: 'utf-8', timeout: 5000 })
    if (r.error) return classifyTmuxError(r.error.message, (r.error as NodeJS.ErrnoException).code) === 'none' ? false : null
    if (r.status === 0) return true
    const text = `${r.stderr ?? ''}`
    if (/can't find session|session not found/i.test(text)) return false
    return classifyTmuxError(text) === 'none' ? false : null
  } catch {
    return null
  }
}

/** tmux access used by default everywhere in the live watch (tests replace the members). */
export const tmuxIo: { list: () => Promise<string[] | null>; has: (name: string) => boolean | null } = {
  list: () => listTmuxSessionsStrict(),
  has: (name) => tmuxHasSession(name),
}

/**
 * Stop confirmation for the irreversible reactions — exiting because the manager is
 * gone, dropping a one-shot explicit entry (QA fix1 HIGH-1): the session must be
 * missing from 2 consecutive distinct listings AND `has-session` must confirm it is
 * missing (an error is not a confirmation). Event confirmation, no time grace.
 */
export interface StopConfirmer {
  confirm(session: string, live: LiveView): boolean
}

export function createStopConfirmer(opts: { hasSession?: (name: string) => boolean | null; misses?: number } = {}): StopConfirmer {
  const hasSession = opts.hasSession ?? ((n: string) => tmuxIo.has(n))
  const need = Math.max(1, opts.misses ?? 2)
  const seen = new Map<string, { seq: number; misses: number }>()
  return {
    confirm(session, live) {
      if (live.isRunning(session)) {
        seen.delete(session)
        return false
      }
      const prev = seen.get(session)
      const misses = prev ? (prev.seq === live.seq ? prev.misses : prev.misses + 1) : 1
      seen.set(session, { seq: live.seq, misses })
      if (misses < need) return false
      return hasSession(session) === false
    },
  }
}

export interface LiveListerOptions {
  listTmux?: () => Promise<string[] | null>
  readRegistry?: () => RegisteredSession[]
  /** Reuse one listing for this long (ms) — every monitor of the daemon asks per poll. */
  ttlMs?: number
  now?: () => number
}

export interface LiveLister {
  /** Current running sessions; null = enumeration failed (unknown ≠ none). */
  get(): Promise<LiveView | null>
  /** Forget the cached listing (next get() lists again). */
  invalidate(): void
}

export function createLiveLister(opts: LiveListerOptions = {}): LiveLister {
  const listTmux = opts.listTmux ?? (() => tmuxIo.list())
  const readRegistry = opts.readRegistry ?? (() => readSessionRegistry())
  const ttl = Math.max(0, opts.ttlMs ?? 300)
  const now = opts.now ?? Date.now
  let cached: { at: number; view: LiveView } | null = null
  let inflight: Promise<LiveView | null> | null = null
  let seq = 0
  let lastCount = 0
  let emptyStreak = 0
  return {
    invalidate: () => { cached = null },
    async get() {
      if (cached && now() - cached.at < ttl) return cached.view
      if (inflight) return inflight
      inflight = (async () => {
        try {
          const tmux = await listTmux()
          if (tmux === null) return null
          // An empty listing right after a non-empty one is UNKNOWN (QA fix1 HIGH-1):
          // never "everyone stopped" on one listing. A second consecutive empty
          // listing is accepted (event confirmation, not a time grace).
          if (tmux.length === 0 && lastCount > 0) {
            emptyStreak++
            if (emptyStreak < 2) return null
          } else {
            emptyStreak = 0
          }
          lastCount = tmux.length
          let reg: RegisteredSession[] = []
          try { reg = readRegistry() } catch { reg = [] }
          const view = buildLiveView(tmux, reg, ++seq)
          cached = { at: now(), view }
          return view
        } catch {
          return null
        } finally {
          inflight = null
        }
      })()
      return inflight
    },
  }
}

// ── ownership (first registration wins) ──────────────────────────────────────

/**
 * On-disk `sessions` of a current daemon (MED-A, legacy compatibility): what it
 * watches now plus every explicit entry, standby included. A 0.10.4 daemon only
 * reads `sessions` to decide whether to yield its self-watch / skip a session;
 * without the standby entries two versions would wait on each other. Pure.
 */
export function legacySessions(watching: string[], entries: SmonWatchEntries): string[] {
  return [...new Set([...watching, ...entries.explicit.map((x) => x.session)])]
}


/**
 * Registration time with which daemon `inst` lays claim to `session`, or null when
 * none of its entries matches. A pattern never matches the daemon's own notify
 * target (a session never notifies itself). Legacy daemons (no `entries`): their
 * recorded sessions / patterns count, registered at `startedAt`. Pure.
 */
export function registrationFor(inst: SmonState, session: string): number | null {
  if (inst.kind === 'collector') return null
  const s = normalizeSessionName(session)
  const notify = inst.notifySession ? normalizeSessionName(inst.notifySession) : ''
  const times: number[] = []
  if (inst.entries) {
    for (const e of inst.entries.explicit) if (e.session === s) times.push(e.registeredAt)
    if (s !== notify) for (const p of inst.entries.patterns) if (matchesPattern(s, p.pattern)) times.push(p.registeredAt)
  } else {
    const selfOnly = inst.roles?.selfWatch?.status === 'active' && inst.roles.selfWatch.session === s && !(inst.roles.approve ?? []).includes(s)
    const listed = !selfOnly && (inst.sessions ?? []).includes(s)
    const byPattern = s !== notify && (inst.patterns ?? []).some((p) => p.includes('*') && matchesPattern(s, p))
    // A legacy daemon cannot yield (no claims, and its startedAt drifts with every
    // state write): its match always counts as the earliest (QA fix1 HIGH-3).
    if (listed || byPattern) times.push(Number.NEGATIVE_INFINITY)
  }
  return times.length > 0 ? Math.min(...times) : null
}

/**
 * Another daemon owns `session` by registration: it has a matching entry registered
 * before `selfAt` (equal time → lower pid wins). Returns that daemon's pid, or null. Pure.
 */
export function ownerElsewhere(session: string, selfPid: number, selfAt: number, instances: SmonState[]): number | null {
  let best: { pid: number; at: number } | null = null
  for (const inst of instances) {
    if (inst.pid === selfPid) continue
    const at = registrationFor(inst, session)
    if (at === null) continue
    if (!best || at < best.at || (at === best.at && inst.pid < best.pid)) best = { pid: inst.pid, at }
  }
  if (!best) return null
  return best.at < selfAt || (best.at === selfAt && best.pid < selfPid) ? best.pid : null
}

// ── the watch set of one monitor ─────────────────────────────────────────────

export type WatchOrigin = { kind: 'explicit' } | { kind: 'pattern'; pattern: string }

export function describeOrigin(o: WatchOrigin): string {
  return o.kind === 'explicit' ? 'explicit' : `pattern '${o.pattern}'`
}

export interface WatchChange {
  session: string
  origin: WatchOrigin
  /** added: newly watched · stopped: its tmux is gone · released: still running but no longer ours (owner / no match). */
  kind: 'added' | 'stopped' | 'released'
  /** released: pid of the daemon that owns it now (if known). */
  ownerPid?: number | null
}

export interface ReconcileResult {
  /** Sessions this monitor watches after this pass. */
  watching: string[]
  changes: WatchChange[]
  /** Explicit entries dropped in this pass because their session stopped (one-shot). */
  ended: string[]
}

export interface WatchSetOptions {
  explicit: string[]
  patterns: string[]
  registeredAt: number
  /** Never matched by a pattern (the notify target). */
  exclude?: string
  /** Try to take / keep the per-session claim. */
  claim: (session: string) => boolean
  release: (session: string) => void
  /** Owner pid when a claim fails (for the notice). */
  ownerOf?: (session: string) => number | null
  /**
   * Confirm that an explicit session really stopped before its one-shot entry is
   * dropped (default: missing from the listing is enough). Unconfirmed → kept.
   */
  confirmStopped?: (session: string, live: LiveView) => boolean
  /**
   * An approval / judgment for this session is in flight: do not yield it (no claim
   * re-check, no release) until it finished (QA fix1 MED-1).
   */
  busy?: (session: string) => boolean
}

export interface WatchSet {
  reconcile(live: LiveView): ReconcileResult
  /** Currently watched sessions and where each came from. */
  watching(): Map<string, WatchOrigin>
  /** Matching running sessions this set does not watch because another daemon owns them. */
  standby(): string[]
  explicitRemaining(): string[]
  patterns(): string[]
  registeredAt: number
  /** Patterns or explicit entries left. */
  hasEntries(): boolean
  /** Release every claim (shutdown). */
  releaseAll(): void
}

export function createWatchSet(opts: WatchSetOptions): WatchSet {
  const explicit = new Set(opts.explicit.map((s) => normalizeSessionName(s)))
  const patterns = [...opts.patterns]
  const exclude = opts.exclude ? normalizeSessionName(opts.exclude) : ''
  let current = new Map<string, WatchOrigin>()
  let standby: string[] = []

  return {
    registeredAt: opts.registeredAt,
    watching: () => new Map(current),
    standby: () => [...standby],
    explicitRemaining: () => [...explicit],
    patterns: () => [...patterns],
    hasEntries: () => patterns.length > 0 || explicit.size > 0,
    releaseAll() {
      for (const s of current.keys()) opts.release(s)
      current = new Map()
    },
    reconcile(live: LiveView): ReconcileResult {
      const ended: string[] = []
      for (const s of [...explicit]) {
        if (live.isRunning(s)) continue
        let confirmed = true
        try { confirmed = opts.confirmStopped ? opts.confirmStopped(s, live) : true } catch { confirmed = false }
        if (confirmed) {
          explicit.delete(s)
          ended.push(s)
        }
      }
      const isBusy = (s: string): boolean => {
        try { return opts.busy?.(s) === true } catch { return false }
      }
      const candidates = new Map<string, WatchOrigin>()
      for (const s of explicit) candidates.set(s, { kind: 'explicit' })
      for (const name of live.names) {
        if (candidates.has(name) || (exclude && name === exclude)) continue
        const p = patterns.find((pat) => matchesPattern(name, pat))
        if (p) candidates.set(name, { kind: 'pattern', pattern: p })
      }
      // In-flight decisions keep their session (and claim) until they finished.
      for (const [s, origin] of current) if (!candidates.has(s) && isBusy(s)) candidates.set(s, origin)
      const next = new Map<string, WatchOrigin>()
      const nextStandby: string[] = []
      for (const [s, origin] of candidates) {
        if (current.has(s) && isBusy(s)) {
          next.set(s, current.get(s)!)
          continue
        }
        let ok = false
        try { ok = opts.claim(s) } catch { ok = false }
        if (ok) next.set(s, origin)
        else nextStandby.push(s)
      }
      const changes: WatchChange[] = []
      for (const [s, origin] of current) {
        if (next.has(s)) continue
        try { opts.release(s) } catch { /* best effort */ }
        if (!live.isRunning(s)) changes.push({ session: s, origin, kind: 'stopped' })
        else changes.push({ session: s, origin, kind: 'released', ownerPid: opts.ownerOf?.(s) ?? null })
      }
      for (const [s, origin] of next) if (!current.has(s)) changes.push({ session: s, origin, kind: 'added' })
      current = next
      standby = nextStandby
      return { watching: [...next.keys()], changes, ended }
    },
  }
}

/** One-line notice for a watch-set change (sent to the notify manager). Pure. */
export function formatWatchChange(c: WatchChange): { type: 'info' | 'stopped'; message: string } {
  const from = describeOrigin(c.origin)
  switch (c.kind) {
    case 'added':
      return { type: 'info', message: `watch: added (${from}) — running and matching` }
    case 'stopped':
      // Explicit: the stop is confirmed over ≥2 listings, so the monitor has already
      // sent its own "[STOPPED] Session terminated" — this line only reports the drop.
      return c.origin.kind === 'explicit'
        ? { type: 'info', message: 'watch: removed (explicit) — stopped; one-shot entry dropped, not re-added' }
        : { type: 'stopped', message: `Session terminated — removed from watch (${from})` }
    default:
      return {
        type: 'info',
        message: `watch: removed (${from}) — ${c.ownerPid ? `owned by smon PID ${c.ownerPid} (earlier registration)` : 'no longer claimable by this daemon'}`,
      }
  }
}

// ── daemon lifetime ──────────────────────────────────────────────────────────

/**
 * Why the daemon must exit now, or null. `managerRunning` null = unknown (listing
 * failed) → never exit on it. Pure.
 *   - the notify manager stopped → its patterns are dropped, the daemon exits;
 *   - nothing left: no pattern, no explicit entry and no active self-watch.
 */
export function exitReason(input: {
  manager?: string
  managerRunning: boolean | null
  hasEntries: boolean
  selfWatchActive: boolean
}): string | null {
  if (input.manager && input.managerRunning === false) {
    return `notify manager ${input.manager} stopped — dropping its patterns, releasing locks, exiting`
  }
  if (!input.hasEntries && !input.selfWatchActive) {
    return 'nothing left to watch (no pattern, no running explicit session, no active self-watch) — exiting'
  }
  return null
}
