/**
 * Live per-session status for `smon status` (smon-cli 0.8.6).
 *
 * Reads smon-core's live state files (contract v1, smon-core >= 0.4.2):
 *   <dir>/<pid>.json   dir = $SMON_LIVE_DIR or ~/.ist/smon/live
 * joined with smon-cli's ~/.ist/smon/<pid>.json by pid. A file is stale when
 * its pid is not alive or lastUpdated is older than LIVE_STALE_AFTER_MS.
 *
 * unwatched = running ist sessions that have a manager (isesh state `manager`,
 * else a running session whose name is a `<name>-` prefix) minus the union of
 * sessions over all FRESH live files. Unwatched ones are screen-captured
 * (read-only) to flag a prompt nobody will answer.
 *
 * Read-only throughout. Nothing is truncated.
 */

import { readdirSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { LIVE_STALE_AFTER_MS, LIVE_STATE_SCHEMA_VERSION, type LiveSessionState, type LiveStateFile } from '@ist/smon-core'

export { LIVE_STALE_AFTER_MS }
export const LIVE_SCHEMA_VERSION = LIVE_STATE_SCHEMA_VERSION

/** Same resolution as smon-core defaultLiveStateDir(). */
export function liveStateDir(): string {
  return process.env.SMON_LIVE_DIR || join(homedir(), '.ist', 'smon', 'live')
}

export interface LiveFileEntry {
  pid: number
  file: string
  /** pid alive and lastUpdated within LIVE_STALE_AFTER_MS (and schema readable). */
  fresh: boolean
  /** Why not fresh: 'pid not alive' | 'not updated for Ns' | 'unreadable: …' | 'unsupported schemaVersion N'; null when fresh. */
  staleReason: string | null
  lastUpdated: number | null
  startedAt: number | null
  sessions: LiveSessionState[]
}

const pidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch (e: any) { return e?.code === 'EPERM' }
}

/** Read every <pid>.json under the live dir. Never throws ([] when the dir is missing). */
export function readLiveFiles(
  dir: string = liveStateDir(),
  now: number = Date.now(),
  isAlive: (pid: number) => boolean = pidAlive,
): LiveFileEntry[] {
  let names: string[] = []
  try { names = readdirSync(dir).filter((n) => /^\d+\.json$/.test(n)) } catch { return [] }
  const out: LiveFileEntry[] = []
  for (const name of names) {
    const file = join(dir, name)
    const pid = parseInt(name, 10)
    let data: LiveStateFile | null = null
    let err: string | null = null
    try {
      data = JSON.parse(readFileSync(file, 'utf-8')) as LiveStateFile
      if (!data || typeof data !== 'object') throw new Error('not an object')
    } catch (e) {
      err = `unreadable: ${(e as Error).message}`
      data = null
    }
    const lastUpdated = data && typeof data.lastUpdated === 'number' ? data.lastUpdated : null
    let staleReason: string | null = err
    if (!staleReason && data && data.schemaVersion !== LIVE_SCHEMA_VERSION) staleReason = `unsupported schemaVersion ${String(data.schemaVersion)}`
    if (!staleReason && !isAlive(pid)) staleReason = 'pid not alive'
    if (!staleReason && (lastUpdated === null || now - lastUpdated > LIVE_STALE_AFTER_MS)) {
      staleReason = lastUpdated === null ? 'no lastUpdated' : `not updated for ${Math.round((now - lastUpdated) / 1000)}s`
    }
    out.push({
      pid,
      file,
      fresh: staleReason === null,
      staleReason,
      lastUpdated,
      startedAt: data && typeof data.startedAt === 'number' ? data.startedAt : null,
      sessions: data && Array.isArray(data.sessions) ? data.sessions.filter((s) => s && typeof s.session === 'string') : [],
    })
  }
  return out.sort((a, b) => a.pid - b.pid)
}

// ── manager resolution ────────────────────────────────────────────────────

/** isesh session state `manager` (~/.ist/state/sessions/<s>.json). null when absent/unreadable. */
export function readStateManager(session: string): string | null {
  try {
    const st = JSON.parse(readFileSync(join(homedir(), '.ist', 'state', 'sessions', `${session}.json`), 'utf-8'))
    const v = st?.manager
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (v && typeof v === 'object' && typeof v.value === 'string' && v.value.trim()) return v.value.trim()
  } catch { /* none */ }
  return null
}

/** Longest OTHER running session that is a `<name>-` prefix of `session`. Pure. */
export function prefixManager(session: string, running: string[]): string | null {
  let best: string | null = null
  for (const m of running) {
    if (m === session || !session.startsWith(`${m}-`)) continue
    if (!best || m.length > best.length) best = m
  }
  return best
}

/** sbot approver / judge helper sessions (sbot-<x>-approver) are not workers. Pure. */
export function isHelperSession(session: string): boolean {
  return /^sbot-.+-approver$/.test(session)
}

// ── report ────────────────────────────────────────────────────────────────

export interface UnwatchedSession {
  session: string
  manager: string
  managerSource: 'state' | 'prefix'
  /** A live prompt is on screen (nobody will answer it). null = could not capture. */
  waiting: boolean | null
  /** Captured pane (only when waiting), in full. */
  screen: string | null
  /** A running smon daemon lists this session but has no fresh live file (older smon-core, or just starting). */
  listedByDaemonWithoutLive: number[]
}

export interface LiveStatusDeps {
  /** Running ist session names (without the ist-- prefix). */
  listSessions: () => Promise<string[]>
  managerOf: (session: string) => string | null
  capture: (session: string) => Promise<string | null>
  isLivePrompt: (screen: string) => boolean
}

/**
 * Unwatched sessions grouped by manager. `watched` = union over fresh live
 * files; `daemonSessions` = pid → sessions a running daemon lists (from its
 * smon-cli state) to annotate sessions covered only by a daemon without a
 * live file. `manager` filters to one manager.
 */
export async function computeUnwatched(
  watched: Set<string>,
  daemonSessions: Map<number, string[]>,
  deps: LiveStatusDeps,
  manager?: string,
): Promise<UnwatchedSession[]> {
  let running: string[] = []
  try { running = await deps.listSessions() } catch { running = [] }
  const candidates: Omit<UnwatchedSession, 'waiting' | 'screen'>[] = []
  for (const s of running) {
    if (watched.has(s) || isHelperSession(s)) continue
    let m: string | null = null
    let src: 'state' | 'prefix' = 'state'
    try { m = deps.managerOf(s) } catch { m = null }
    if (!m) { m = prefixManager(s, running); src = 'prefix' }
    if (!m || m === s) continue
    if (manager && m !== manager) continue
    const listedBy = [...daemonSessions].filter(([, ss]) => ss.includes(s)).map(([pid]) => pid)
    candidates.push({ session: s, manager: m, managerSource: src, listedByDaemonWithoutLive: listedBy })
  }
  const results = await Promise.all(candidates.map(async (c) => {
    let screen: string | null = null
    try { screen = await deps.capture(c.session) } catch { screen = null }
    if (screen === null) return { ...c, waiting: null, screen: null }
    let waiting = false
    try { waiting = deps.isLivePrompt(screen) } catch { waiting = false }
    return { ...c, waiting, screen: waiting ? screen : null }
  }))
  return results.sort((a, b) => a.manager.localeCompare(b.manager) || a.session.localeCompare(b.session))
}

// ── formatting ────────────────────────────────────────────────────────────

/** '1h 2m 3s' / '45s'. Pure. */
export function formatDuration(ms: number): string {
  const t = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(t / 3600)
  const m = Math.floor((t % 3600) / 60)
  const s = t % 60
  if (h > 0) return `${h}h ${m}m ${s}s`
  if (m > 0) return `${m}m ${s}s`
  return `${s}s`
}

const clock = (ms: number): string => new Date(ms).toLocaleTimeString()

/** 'working' | 'idle' | 'stopped' | 'waiting:judging' | 'waiting:escalated' | 'waiting:pending'. Pure. */
export function liveLabel(s: LiveSessionState): string {
  if (s.state !== 'waiting') return s.state
  return `waiting:${s.waitingStatus ?? 'pending'}`
}

/**
 * One session, in full (no truncation). Pure apart from `now`.
 *   w1: working
 *   w1: waiting:judging — sbot judging for 1m 45s (since 19:20:01), waiting 2m 3s
 *       target: <full>
 *   w1: waiting:escalated — escalated at 19:20:01 (3m 2s ago), delivery delivered, waiting 4m
 *       reason: <full>
 *       file: <path>
 *   w1: waiting:pending — not handled yet, waiting 12s
 */
export function formatLiveSession(s: LiveSessionState & { roles?: LiveRoleName[] }, now: number, indent = '    '): string[] {
  const roles = s.roles ?? [liveRoleOf(s)]
  const tag = roles.length === 1 && roles[0] === 'primary' ? '' : ` [${roles.join('+')}]`
  const label = liveLabel(s) + tag
  if (s.state !== 'waiting') return [`${indent}${s.session}: ${label}`]
  const waited = s.waitingSince !== null && s.waitingSince !== undefined ? `waiting ${formatDuration(now - s.waitingSince)}` : 'waiting'
  const sub = `${indent}    `
  const lines: string[] = []
  const status = s.waitingStatus ?? 'pending'
  if (status === 'judging') {
    const since = s.approvalInFlightSince
    const elapsed = since !== null && since !== undefined ? now - since : s.approvalElapsedMs
    lines.push(`${indent}${s.session}: ${label} — sbot judging${elapsed !== null && elapsed !== undefined ? ` for ${formatDuration(elapsed)}` : ''}${since ? ` (since ${clock(since)})` : ''}, ${waited}${s.longJudgmentNotified ? ' · long-judgment notice sent' : ''} — leave it alone`)
    lines.push(`${sub}target: ${s.judgmentTarget ?? '(unknown)'}`)
  } else if (status === 'escalated') {
    const e = s.escalation
    lines.push(`${indent}${s.session}: ${label} — ${e ? `escalated at ${clock(e.at)} (${formatDuration(now - e.at)} ago), delivery ${e.delivery}` : 'escalated'}, ${waited} — needs a human`)
    if (e) {
      lines.push(`${sub}reason: ${e.reason}`)
      lines.push(`${sub}file: ${e.file ?? '(none)'}`)
    }
    if (s.botJudging && s.judgmentTarget) lines.push(`${sub}(approver re-called on it: ${s.judgmentTarget})`)
  } else {
    lines.push(`${indent}${s.session}: ${label} — not handled yet, ${waited}`)
  }
  return lines
}

// ── per-process merge (smon-core >= 0.4.3) ────────────────────────────────

export type LiveRoleName = 'primary' | 'approve' | 'self-watch'

/** A session as shown by `smon status`: one entry per session, every role it is watched under. */
export type MergedLiveSession = LiveSessionState & { roles: LiveRoleName[] }

const STATE_RANK: Record<string, number> = { waiting: 4, working: 3, idle: 2, stopped: 1 }
const ROLE_ORDER: LiveRoleName[] = ['primary', 'self-watch', 'approve']

/** The role of a live entry; a file from smon-core < 0.4.3 has none → 'primary'. Pure. */
export function liveRoleOf(s: Pick<LiveSessionState, 'session'> & { role?: unknown }): LiveRoleName {
  return s.role === 'approve' || s.role === 'self-watch' ? s.role : 'primary'
}

/**
 * One entry per session (a process may list a session under several roles).
 * Representative: the most urgent state (waiting > working > idle > stopped),
 * then a judging/escalated waiting over a pending one, then primary first. Pure.
 */
export function dedupeLiveSessions(sessions: LiveSessionState[]): MergedLiveSession[] {
  const by = new Map<string, LiveSessionState[]>()
  for (const s of sessions) {
    const list = by.get(s.session)
    if (list) list.push(s)
    else by.set(s.session, [s])
  }
  const out: MergedLiveSession[] = []
  for (const list of by.values()) {
    const score = (s: LiveSessionState) =>
      (STATE_RANK[s.state] ?? 0) * 100 + (s.waitingStatus && s.waitingStatus !== 'pending' ? 10 : 0) - ROLE_ORDER.indexOf(liveRoleOf(s))
    const rep = [...list].sort((a, b) => score(b) - score(a))[0]
    const roles = ROLE_ORDER.filter((r) => list.some((s) => liveRoleOf(s) === r))
    out.push({ ...rep, roles })
  }
  return out
}

/** Does this live file come from smon-core < 0.4.3 (no role field: one monitor may have overwritten the others)? Pure. */
export function isPreMergeLiveFile(sessions: Array<{ role?: unknown }>): boolean {
  return sessions.length === 0 || sessions.some((s) => s.role === undefined)
}
