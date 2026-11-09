/**
 * Live per-session state file (contract v1, 2026-10-10).
 *
 * Lets other processes (`smon status`, managers) tell a worker that is purely
 * waiting (needs action) from one that is waiting while an sbot judgment is
 * running (leave it alone).
 *
 * Path:  <dir>/<pid>.json   dir = $SMON_LIVE_DIR or ~/.ist/smon/live
 *        (one file per smon daemon; join with smon-cli's ~/.ist/smon/<pid>.json
 *        by pid. A separate dir because that file belongs to smon-cli and its
 *        readers glob ~/.ist/smon/<digits>.json.)
 * Mode:  dir 0700, file 0600. Written atomically (tmp file + rename).
 *
 *   {
 *     "schemaVersion": 1,
 *     "pid": 12345,                 // daemon pid
 *     "startedAt": 1791624201222,   // epoch ms, daemon (monitor) start
 *     "lastUpdated": 1791624305000, // epoch ms, this write
 *     "sessions": [
 *       {
 *         "session": "worker-1",
 *         "role": "primary",                   // monitor that watches it: "primary" | "approve" | "self-watch" (v1 additive, 0.4.3)
 *         "state": "waiting",                 // "idle" | "working" | "waiting" | "stopped"
 *         "waitingSince": 1791624250000,       // epoch ms, start of the continuous 'waiting' run; null unless waiting
 *         "waitingStatus": "judging",          // null unless state="waiting":
 *                                              //   "judging"   sbot judgment in flight → leave it alone
 *                                              //   "escalated" sent to the manager, awaiting a human (see "escalation")
 *                                              //   "pending"   not handled yet (no judgment running, nothing escalated)
 *         "escalation": null,                  // last escalation of this waiting run, or null:
 *                                              //   { "at": epoch ms, "reason": "<first line, full>",
 *                                              //     "file": "/…/.ist/smon/escalations/<session>-<ts>.txt" | null,
 *                                              //     "delivery": "queued" | "delivered" | "failed" }
 *         "botJudging": true,                  // an approver (sbot) judgment is in flight
 *         "approvalInFlightSince": 1791624260000, // epoch ms; null when botJudging=false
 *         "approvalElapsedMs": 45000,          // lastUpdated - approvalInFlightSince; null when not judging
 *         "judgmentTarget": "…",               // what the bot is judging, in full (never cut); null when not judging
 *         "longJudgmentNotified": false,       // the long-judgment INFO notice was sent for this prompt
 *         "lastUpdated": 1791624305000         // epoch ms, when this entry was last refreshed
 *       }
 *     ]
 *   }
 *
 * One file per PROCESS (0.4.3): a daemon may run several SessionMonitors
 * (smon-cli --self-watch: primary workers + approve-only self-watch). Each
 * monitor registers here and contributes only its own sessions; every write
 * merges all monitors of the process. A monitor that stops removes only its
 * sessions; the file is deleted when the last one stops. The same session may
 * appear once per role. `startedAt` = earliest monitor start in the process.
 *
 * Only sessions this daemon watches are listed. 'unwatched' (a running worker
 * no live daemon lists) is for the reader to compute: running session list
 * minus the union of `sessions[].session` over all fresh files.
 *
 * Freshness: the daemon rewrites the file at least every LIVE_HEARTBEAT_MS
 * (and on every change). Readers treat the file as stale when the pid is not
 * alive or lastUpdated is older than LIVE_STALE_AFTER_MS. On a clean stop the
 * file is removed; files of dead pids are pruned at the next daemon start.
 * Additive fields may appear in v1; a breaking change bumps schemaVersion.
 */

import { chmodSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

export const LIVE_STATE_SCHEMA_VERSION = 1
export const LIVE_HEARTBEAT_MS = 10_000
export const LIVE_STALE_AFTER_MS = 30_000

export type LiveSessionStateName = 'idle' | 'working' | 'waiting' | 'stopped'

export type LiveWaitingStatus = 'judging' | 'escalated' | 'pending'

export interface LiveEscalation {
  at: number
  reason: string
  file: string | null
  delivery: 'queued' | 'delivered' | 'failed'
}

export type LiveRole = 'primary' | 'approve' | 'self-watch'

export interface LiveSessionState {
  session: string
  role: LiveRole
  state: LiveSessionStateName
  waitingSince: number | null
  waitingStatus: LiveWaitingStatus | null
  escalation: LiveEscalation | null
  botJudging: boolean
  approvalInFlightSince: number | null
  approvalElapsedMs: number | null
  judgmentTarget: string | null
  longJudgmentNotified: boolean
  lastUpdated: number
}

export interface LiveStateFile {
  schemaVersion: number
  pid: number
  startedAt: number
  lastUpdated: number
  sessions: LiveSessionState[]
}

export function defaultLiveStateDir(): string {
  return process.env.SMON_LIVE_DIR || join(homedir(), '.ist', 'smon', 'live')
}

export function liveStatePath(dir: string, pid: number = process.pid): string {
  return join(dir, `${pid}.json`)
}

/** Content key without timestamps / elapsed: equal keys ⇒ nothing changed. Pure. */
export function liveStateKey(sessions: LiveSessionState[]): string {
  return JSON.stringify(sessions.map((s) => ({ ...s, approvalElapsedMs: null, lastUpdated: 0 })))
}

/** Atomic write (tmp + rename). Returns false on failure; never throws. */
export function writeLiveState(dir: string, f: LiveStateFile): boolean {
  const path = liveStatePath(dir, f.pid)
  const tmp = `${path}.tmp.${process.pid}`
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try { chmodSync(dir, 0o700) } catch { /* not ours */ }
    writeFileSync(tmp, JSON.stringify(f, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 })
    renameSync(tmp, path)
    return true
  } catch {
    try { unlinkSync(tmp) } catch { /* ignore */ }
    return false
  }
}

export function removeLiveState(dir: string, pid: number = process.pid): void {
  try { unlinkSync(liveStatePath(dir, pid)) } catch { /* already gone */ }
}

const pidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch (e: any) { return e?.code === 'EPERM' }
}

/** Remove files (and leftover tmp files) of daemons that are no longer alive. Never throws. */
export function pruneDeadLiveStates(dir: string, isAlive: (pid: number) => boolean = pidAlive): number {
  let removed = 0
  try {
    for (const name of readdirSync(dir)) {
      const m = /^(\d+)\.json(?:\.tmp\.\d+)?$/.exec(name)
      if (!m) continue
      const pid = Number(m[1])
      if (pid === process.pid || isAlive(pid)) continue
      try { unlinkSync(join(dir, name)); removed++ } catch { /* ignore */ }
    }
  } catch { /* dir missing */ }
  return removed
}

// ── Per-process registry: every monitor of this process shares one file ──

export interface LiveContributor {
  /** Directory of the file this monitor contributes to. */
  dir: string
  startedAt: number
  /** This monitor's sessions only, as of `now`. Must not throw. */
  snapshot: (now: number) => LiveSessionState[]
}

const contributors = new Map<symbol, LiveContributor>()
let exitHookInstalled = false

/** Dirs that currently have at least one contributor in this process. */
function liveDirs(): Set<string> {
  return new Set([...contributors.values()].map((c) => c.dir))
}

/**
 * Register a monitor. Installs (once per process) an exit hook that removes
 * this process's files. Returns the handle for flush / unregister.
 */
export function registerLiveContributor(c: LiveContributor): symbol {
  const id = Symbol('live-contributor')
  contributors.set(id, c)
  if (!exitHookInstalled) {
    exitHookInstalled = true
    process.once('exit', () => {
      for (const dir of liveDirs()) removeLiveState(dir)
    })
  }
  return id
}

/** Merge every contributor of `dir` in this process and write the file. Never throws. */
export function flushLiveState(dir: string, now: number = Date.now()): boolean {
  const mine = [...contributors.values()].filter((c) => c.dir === dir)
  if (mine.length === 0) { removeLiveState(dir); return true }
  const sessions: LiveSessionState[] = []
  for (const c of mine) {
    try { sessions.push(...c.snapshot(now)) } catch { /* skip a broken contributor */ }
  }
  const startedAt = Math.min(...mine.map((c) => c.startedAt))
  return writeLiveState(dir, { schemaVersion: LIVE_STATE_SCHEMA_VERSION, pid: process.pid, startedAt, lastUpdated: now, sessions })
}

/** Remove a monitor: its sessions leave the file; the file is deleted with the last one. */
export function unregisterLiveContributor(id: symbol): void {
  const c = contributors.get(id)
  if (!c) return
  contributors.delete(id)
  flushLiveState(c.dir)
}
