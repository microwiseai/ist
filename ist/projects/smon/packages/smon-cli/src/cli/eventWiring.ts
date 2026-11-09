/**
 * Event stream wiring (@ist/smon-events). Records only what smon already has —
 * no new judgments. The package owns the line format, writing and validation;
 * this module only decides WHAT to emit and WHEN:
 *
 *   watch.start / watch.stop  — daemon lifecycle (startEventLog / stop)
 *   waiting.transition        — a session's live `waitingStatus` changed
 *                               (pending / escalated / judging / null)
 *   escalation.delivery       — a live escalation's `delivery` changed
 *                               (null → queued → delivered | failed → … → null)
 *
 * The last two are derived by diffing this daemon's OWN live state file
 * (~/.ist/smon/live/<pid>.json, written by smon-core for every monitor of the
 * process). The poll is independent of smon-core's monitor loop; smon-core
 * writes the file atomically (tmp + rename), so a read never sees a torn file.
 * Reading only observes what smon-core already did — it never gates an action.
 *
 * Limitation: the file is polled once per interval, so a state that lasted
 * less than one poll (e.g. queued → failed → queued between two reads) may not
 * be recorded. Escalations cancelled before they were sent (stale prompt) never
 * reach the live file and are not recorded.
 *
 * Shutdown: emits only enqueue; the writer (and any closer added with
 * addExitCloser) is flushed by closeSync() from process 'exit' — synchronous,
 * covers process.exit(0) and every process.exit(1) path. Never throws.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { createEventWriter, defaultLiveStateDir, type EventWriter } from '@ist/smon-events'
import { isValidEscalateTo } from './selfWatchEscalation.js'

export type Delivery = 'queued' | 'delivered' | 'failed'

export interface LiveSessionLike {
  session: string
  role?: string
  waitingStatus?: string | null
  escalation?: { at?: unknown; delivery?: unknown } | null
}

export interface WaitingTransition {
  session: string
  role: string
  from: string | null
  to: string | null
}

export interface DeliveryTransition {
  session: string
  role: string
  at: number
  from: Delivery | null
  to: Delivery | null
}

/** Own live file path (same default dir as smon-core: $SMON_LIVE_DIR or ~/.ist/smon/live). */
export function ownLiveFile(pid: number = process.pid, dir: string = defaultLiveStateDir()): string {
  return join(dir, `${pid}.json`)
}

/** Read the sessions of a live state file; null when missing / unreadable (unknown → no diff). Never throws. */
export function readLiveSessions(path: string): LiveSessionLike[] | null {
  try {
    const j = JSON.parse(readFileSync(path, 'utf-8'))
    return Array.isArray(j?.sessions) ? (j.sessions as LiveSessionLike[]) : null
  } catch {
    return null
  }
}

const roleOf = (s: LiveSessionLike): string => (typeof s.role === 'string' && s.role ? s.role : 'primary')
const keyOf = (session: string, role: string): string => `${session}\u0000${role}`
const valid = (s: LiveSessionLike | null | undefined): s is LiveSessionLike => !!s && typeof s.session === 'string'

/**
 * Diff consecutive snapshots of (session, role) → waitingStatus. A session that
 * left the snapshot while waiting transitions to null. The first snapshot only
 * reports sessions that are already waiting (from null).
 */
export function createWaitingTracker() {
  let prev = new Map<string, { session: string; role: string; status: string | null }>()
  return {
    update(sessions: LiveSessionLike[]): WaitingTransition[] {
      const next = new Map<string, { session: string; role: string; status: string | null }>()
      for (const s of sessions) {
        if (!valid(s)) continue
        const role = roleOf(s)
        const status = typeof s.waitingStatus === 'string' && s.waitingStatus ? s.waitingStatus : null
        next.set(keyOf(s.session, role), { session: s.session, role, status })
      }
      const out: WaitingTransition[] = []
      for (const [k, n] of next) {
        const from = prev.get(k)?.status ?? null
        if (from !== n.status) out.push({ session: n.session, role: n.role, from, to: n.status })
      }
      for (const [k, p] of prev) {
        if (!next.has(k) && p.status !== null) out.push({ session: p.session, role: p.role, from: p.status, to: null })
      }
      prev = next
      return out
    },
  }
}

function escOf(s: LiveSessionLike): { at: number; delivery: Delivery } | null {
  const e = s.escalation
  if (!e || typeof e !== 'object') return null
  if (typeof e.at !== 'number' || !Number.isSafeInteger(e.at)) return null
  if (e.delivery !== 'queued' && e.delivery !== 'delivered' && e.delivery !== 'failed') return null
  return { at: e.at, delivery: e.delivery }
}

/**
 * Diff consecutive snapshots of (session, role) → escalation {at, delivery}.
 * One escalation = one `at`: it appears with from=null, each delivery change
 * is one event, and it ends with to=null when it leaves the snapshot or a
 * newer escalation (different `at`) replaces it.
 */
export function createDeliveryTracker() {
  let prev = new Map<string, { session: string; role: string; at: number; delivery: Delivery }>()
  return {
    update(sessions: LiveSessionLike[]): DeliveryTransition[] {
      const next = new Map<string, { session: string; role: string; at: number; delivery: Delivery }>()
      for (const s of sessions) {
        if (!valid(s)) continue
        const esc = escOf(s)
        if (!esc) continue
        const role = roleOf(s)
        next.set(keyOf(s.session, role), { session: s.session, role, ...esc })
      }
      const out: DeliveryTransition[] = []
      for (const [k, p] of prev) {
        const n = next.get(k)
        if (!n || n.at !== p.at) out.push({ session: p.session, role: p.role, at: p.at, from: p.delivery, to: null })
      }
      for (const [k, n] of next) {
        const p = prev.get(k)
        const from = p && p.at === n.at ? p.delivery : null
        if (from !== n.delivery) out.push({ session: n.session, role: n.role, at: n.at, from, to: n.delivery })
      }
      prev = next
      return out
    },
  }
}

/**
 * Poll the own live file every `intervalMs`; emit waiting.transition and
 * escalation.delivery events. Returns tick() (one read now) and stop(). Never throws.
 */
export function startLiveEvents(deps: {
  writer: Pick<EventWriter, 'emit'>
  intervalMs: number
  read?: () => LiveSessionLike[] | null
}): { tick: () => void; stop: () => void } {
  const waiting = createWaitingTracker()
  const delivery = createDeliveryTracker()
  const read = deps.read ?? (() => readLiveSessions(ownLiveFile()))
  const tick = () => {
    try {
      const sessions = read()
      if (!sessions) return
      for (const t of waiting.update(sessions)) {
        deps.writer.emit({ type: 'waiting.transition', session: t.session, role: t.role, from: t.from, to: t.to })
      }
      for (const t of delivery.update(sessions)) {
        deps.writer.emit({ type: 'escalation.delivery', session: t.session, role: t.role, at: t.at, from: t.from, to: t.to })
      }
    } catch { /* best effort */ }
  }
  const timer = setInterval(tick, Math.max(100, deps.intervalMs))
  timer.unref?.()
  return { tick, stop: () => clearInterval(timer) }
}

export interface EventLogStart {
  /** Explicit (non-wildcard) session names this daemon was started with. */
  sessions: string[]
  /** Every pattern given (wildcards are recorded). */
  patterns: string[]
  notify: string
  /** Self-watched manager, or null. */
  selfWatch: string | null
  /** Raw config selfWatchEscalateTo (validated here, same rule as the self-watch escalator). */
  selfWatchEscalateTo: unknown
  strategy?: string
  version: string
  intervalMs: number
}

/**
 * Start the daemon's event log: writer, process 'exit' flush hook, watch.start,
 * and the live-file poll. Never throws.
 */
export function startEventLog(
  start: EventLogStart,
  deps: {
    writer?: EventWriter
    onExit?: (fn: () => void) => void
    read?: () => LiveSessionLike[] | null
    pid?: number
  } = {},
): { addExitCloser: (fn: () => void) => void; stop: (reason: string) => void } {
  const pid = deps.pid ?? process.pid
  const writer = deps.writer ?? createEventWriter()
  const closers: (() => void)[] = [() => writer.closeSync()]
  const onExit = deps.onExit ?? ((fn) => { process.on('exit', fn) })
  try {
    onExit(() => {
      for (const c of closers) { try { c() } catch { /* never throws */ } }
    })
  } catch { /* never throws */ }
  const escalateTo = start.selfWatch ? (isValidEscalateTo(start.selfWatchEscalateTo) ? start.selfWatchEscalateTo : start.selfWatch) : null
  try {
    writer.emit({
      type: 'watch.start',
      daemon: pid,
      sessions: [...start.sessions],
      patterns: start.patterns.filter((p) => p.includes('*')),
      notify: start.notify || null,
      selfWatch: start.selfWatch ? { session: start.selfWatch, status: 'standby' } : null,
      escalateTo,
      ...(start.strategy ? { strategy: String(start.strategy) } : {}),
      version: start.version,
    })
  } catch { /* never throws */ }
  const live = startLiveEvents({ writer, intervalMs: start.intervalMs, read: deps.read })
  let stopped = false
  return {
    addExitCloser: (fn) => { closers.push(fn) },
    stop: (reason) => {
      if (stopped) return
      stopped = true
      live.tick() // last transitions before the monitors stop
      live.stop()
      try { writer.emit({ type: 'watch.stop', daemon: pid, reason }) } catch { /* never throws */ }
    },
  }
}
