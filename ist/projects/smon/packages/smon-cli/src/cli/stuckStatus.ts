/**
 * `smon status --stuck` — only the waiting sessions that are dead or blocked.
 *
 * Pure classification over the `smon status --json` report (no new detection):
 *
 *   orphaned               a prompt nobody will handle: on screen but no fresh live
 *                          file lists the session (unwatched[].waiting), or a waiting
 *                          session whose daemon is dead (alive:false) / whose live
 *                          file is stale (live.fresh=false — last-known values)
 *   undelivered-escalation escalation.delivery !== 'delivered' (queued | failed) —
 *                          no grace period; the age is in the label
 *   stuck-judging          waitingStatus 'judging' for longer than judgmentTimeoutMs
 *   abandoned              escalated + delivered, still waiting abandonedWaitingMs
 *                          after the escalation (no human answered)
 *
 * A session listed by any FRESH live file is never orphaned by another (stale /
 * dead) daemon's last-known copy. Thresholds of 0 turn their category off.
 */

import type { StatusJson, StatusJsonLive } from './status.js'
import type { MergedLiveSession } from './liveStatus.js'
import { formatDuration } from './liveStatus.js'

export type StuckCategory = 'undelivered-escalation' | 'orphaned' | 'abandoned' | 'stuck-judging'

/** Display / sort order: most dangerous first. */
export const STUCK_CATEGORY_ORDER: StuckCategory[] = ['undelivered-escalation', 'orphaned', 'abandoned', 'stuck-judging']

export interface StuckItem {
  session: string
  /** Daemon whose live entry this is; null for an unwatched session. */
  pid: number | null
  category: StuckCategory
  /** Time in the stuck condition (see each category); null when unknown. */
  elapsedMs: number | null
  /** Threshold the elapsed time was compared with; null when the category has none. */
  thresholdMs: number | null
  /** Human-readable cause (full, never cut). */
  reason: string
  /** Live waitingStatus as last reported; null for an unwatched session. */
  waitingStatus: string | null
}

export interface StuckReport {
  thresholds: { judgmentTimeoutMs: number; abandonedWaitingMs: number }
  items: StuckItem[]
}

export interface StuckThresholdInput {
  judgmentTimeoutMs: number
  abandonedWaitingMs: number
}

const sinceMs = (now: number, t: number | null | undefined): number | null =>
  typeof t === 'number' ? Math.max(0, now - t) : null

/** Judging elapsed: approvalInFlightSince, else approvalElapsedMs, else waitingSince. Pure. */
export function judgingElapsedMs(s: MergedLiveSession, now: number): number | null {
  return sinceMs(now, s.approvalInFlightSince)
    ?? (typeof s.approvalElapsedMs === 'number' ? s.approvalElapsedMs : null)
    ?? sinceMs(now, s.waitingSince)
}

/** Categories of one waiting session of a FRESH live file. Pure. */
function classifyFreshSession(s: MergedLiveSession, pid: number | null, now: number, t: StuckThresholdInput): StuckItem[] {
  const out: StuckItem[] = []
  const base = { session: s.session, pid, waitingStatus: s.waitingStatus ?? 'pending' }
  const e = s.escalation
  if (e && e.delivery !== 'delivered') {
    const age = sinceMs(now, e.at)
    out.push({
      ...base,
      category: 'undelivered-escalation',
      elapsedMs: age,
      thresholdMs: null,
      reason: `escalation ${e.delivery === 'failed' ? 'delivery FAILED' : `queued${age !== null ? ` for ${formatDuration(age)}` : ''}`} — the manager has not received it: ${e.reason}`,
    })
  }
  if (s.waitingStatus === 'judging' && t.judgmentTimeoutMs > 0) {
    const el = judgingElapsedMs(s, now)
    if (el !== null && el > t.judgmentTimeoutMs) {
      out.push({
        ...base,
        category: 'stuck-judging',
        elapsedMs: el,
        thresholdMs: t.judgmentTimeoutMs,
        reason: `sbot judging for ${formatDuration(el)} (> judgmentTimeoutMs ${formatDuration(t.judgmentTimeoutMs)}) — target: ${s.judgmentTarget ?? '(unknown)'}`,
      })
    }
  }
  if (s.waitingStatus === 'escalated' && e && e.delivery === 'delivered' && t.abandonedWaitingMs > 0) {
    const age = sinceMs(now, e.at)
    if (age !== null && age > t.abandonedWaitingMs) {
      out.push({
        ...base,
        category: 'abandoned',
        elapsedMs: age,
        thresholdMs: t.abandonedWaitingMs,
        reason: `escalation delivered ${formatDuration(age)} ago (> abandonedWaitingMs ${formatDuration(t.abandonedWaitingMs)}), no human answer yet: ${e.reason}`,
      })
    }
  }
  return out
}

/** Classify the report's waiting sessions. Pure apart from `now`. */
export function classifyStuck(report: StatusJson, now: number, t: StuckThresholdInput): StuckReport {
  const items: StuckItem[] = []
  const lives: Array<{ pid: number | null; alive: boolean; live: StatusJsonLive }> = []
  for (const i of report.instances) {
    if (i.kind === 'collector' || !i.live) continue
    lives.push({ pid: i.pid, alive: i.alive, live: i.live })
  }
  for (const l of report.unmatchedLive) {
    const pid = /(\d+)\.json$/.exec(l.file)?.[1]
    lives.push({ pid: pid ? parseInt(pid, 10) : null, alive: true, live: l })
  }

  // Sessions some fresh, alive daemon lists: their stale copies elsewhere are not orphaned.
  const freshlyListed = new Set<string>()
  for (const x of lives) if (x.alive && x.live.fresh) for (const s of x.live.sessions) freshlyListed.add(s.session)

  const orphanedSeen = new Set<string>()
  for (const x of lives) {
    const fresh = x.alive && x.live.fresh
    for (const s of x.live.sessions) {
      if (s.state !== 'waiting') continue
      if (fresh) {
        items.push(...classifyFreshSession(s, x.pid, now, t))
        continue
      }
      if (freshlyListed.has(s.session) || orphanedSeen.has(s.session)) continue
      orphanedSeen.add(s.session)
      const why = !x.alive
        ? `daemon PID ${x.pid ?? '?'} is not alive (stale state entry)`
        : `live file stale (${x.live.staleReason ?? 'unknown'})`
      items.push({
        session: s.session,
        pid: x.pid,
        category: 'orphaned',
        elapsedMs: sinceMs(now, s.waitingSince),
        thresholdMs: null,
        waitingStatus: s.waitingStatus ?? 'pending',
        reason: `${why} — last known waiting:${s.waitingStatus ?? 'pending'}; nobody is handling this prompt`,
      })
    }
  }

  for (const u of report.unwatched) {
    if (u.waiting !== true || orphanedSeen.has(u.session)) continue
    orphanedSeen.add(u.session)
    const listed = u.listedByDaemonWithoutLive.length > 0
      ? ` (listed by PID ${u.listedByDaemonWithoutLive.join(', ')} without a live file)`
      : ''
    items.push({
      session: u.session,
      pid: null,
      category: 'orphaned',
      elapsedMs: null,
      thresholdMs: null,
      waitingStatus: null,
      reason: `prompt on screen but no fresh live file lists it — no smon daemon will answer or report it (manager ${u.manager})${listed}`,
    })
  }

  items.sort((a, b) =>
    STUCK_CATEGORY_ORDER.indexOf(a.category) - STUCK_CATEGORY_ORDER.indexOf(b.category)
    || (b.elapsedMs ?? -1) - (a.elapsedMs ?? -1)
    || a.session.localeCompare(b.session))
  return { thresholds: { judgmentTimeoutMs: t.judgmentTimeoutMs, abandonedWaitingMs: t.abandonedWaitingMs }, items }
}

/** Text lines for `smon status --stuck`. Pure. */
export function formatStuckLines(r: StuckReport, manager: string | null = null): string[] {
  const scope = manager ? ` of ${manager}` : ''
  const off = (ms: number) => (ms > 0 ? formatDuration(ms) : 'off')
  const out = [`=== Stuck waiting sessions${scope} (judgmentTimeoutMs ${off(r.thresholds.judgmentTimeoutMs)}, abandonedWaitingMs ${off(r.thresholds.abandonedWaitingMs)}) ===`]
  if (r.items.length === 0) {
    out.push('  no stuck sessions')
    return out
  }
  for (const i of r.items) {
    const who = i.pid !== null ? `${i.session} (PID ${i.pid})` : i.session
    const el = i.elapsedMs !== null ? formatDuration(i.elapsedMs) : 'elapsed unknown'
    out.push(`  ${who} [${i.category}] ${el} — ${i.reason}`)
  }
  return out
}
