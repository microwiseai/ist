/**
 * Live per-session state file (contract v1, 2026-10-10).
 *
 * Types / constants moved VERBATIM from @ist/smon-core src/liveState.ts (format
 * unchanged, schemaVersion 1). The writer stays in smon-core; this package owns
 * the contract + a reader.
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

import { createHash } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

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

// ── Reader (smon-events) ──

/** Fingerprint of a redacted text: its length and the first 12 hex chars of its sha256. */
export interface RedactedText {
  length: number
  sha256: string
}

export type RedactedLiveEscalation = Omit<LiveEscalation, 'reason'> & { reasonInfo: RedactedText | null }

export type RedactedLiveSessionState = Omit<LiveSessionState, 'judgmentTarget' | 'escalation'> & {
  judgmentTargetInfo: RedactedText | null
  escalation: RedactedLiveEscalation | null
}

export type RedactedLiveStateFile = Omit<LiveStateFile, 'sessions'> & { sessions: RedactedLiveSessionState[] }

export interface LiveStateEntry<S = LiveStateFile> {
  /** daemon pid (file name = state.pid) */
  pid: number
  path: string
  state: S
  /** process `pid` is alive */
  alive: boolean
  /** alive && now - state.lastUpdated <= LIVE_STALE_AFTER_MS */
  fresh: boolean
}

export interface ReadLiveStatesOptions {
  /** default: $SMON_LIVE_DIR or ~/.ist/smon/live */
  dir?: string
  /** default / non-finite → Date.now() */
  now?: number
  /** default: process.kill(pid, 0) (EPERM counts as alive) */
  isAlive?: (pid: number) => boolean
  /**
   * Default false = the file verbatim (judgmentTarget / escalation.reason are FULL text).
   * true = drop those two fields, add judgmentTargetInfo / escalation.reasonInfo
   * ({length, sha256 first 12 hex}). Use redact:true when sharing or storing the result.
   */
  redact?: boolean
}

export const pidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch (e: any) { return e?.code === 'EPERM' }
}

/** {length, sha256 first 12 hex} of a text; null for null/undefined. Non-strings are fingerprinted as JSON. */
export function fingerprintText(v: unknown): RedactedText | null {
  if (v === null || v === undefined) return null
  const text = typeof v === 'string' ? v : (JSON.stringify(v) ?? String(v))
  return { length: text.length, sha256: createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12) }
}

/** Redacted copy of a live state file (unknown fields kept, the two text fields replaced). Pure. */
export function redactLiveState(f: LiveStateFile): RedactedLiveStateFile {
  const sessions: RedactedLiveSessionState[] = []
  for (const s of Array.isArray(f.sessions) ? f.sessions : []) {
    if (s === null || typeof s !== 'object') continue // never pass an unknown shape through unredacted
    const { judgmentTarget, escalation, ...rest } = s
    let esc: RedactedLiveEscalation | null = null
    if (escalation !== null && typeof escalation === 'object') {
      const { reason, ...escRest } = escalation
      esc = { ...escRest, reasonInfo: fingerprintText(reason) }
    }
    sessions.push({ ...rest, judgmentTargetInfo: fingerprintText(judgmentTarget), escalation: esc })
  }
  return { ...f, sessions }
}

/**
 * Read every `<pid>.json` in the live dir (tmp files ignored). Skipped: unparsable
 * files and files whose `pid` is not a positive integer equal to the file-name pid.
 * Unknown fields are passed through. Never throws (missing dir ⇒ []). Sorted by pid.
 * Default = file verbatim; `{ redact: true }` = fingerprints instead of the two text fields.
 */
export async function readLiveStates(opts: ReadLiveStatesOptions & { redact: true }): Promise<LiveStateEntry<RedactedLiveStateFile>[]>
export async function readLiveStates(opts?: ReadLiveStatesOptions & { redact?: false }): Promise<LiveStateEntry<LiveStateFile>[]>
export async function readLiveStates(opts?: ReadLiveStatesOptions): Promise<LiveStateEntry<LiveStateFile | RedactedLiveStateFile>[]>
export async function readLiveStates(opts: ReadLiveStatesOptions = {}): Promise<LiveStateEntry<LiveStateFile | RedactedLiveStateFile>[]> {
  const dir = opts.dir ?? defaultLiveStateDir()
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now()
  const isAlive = opts.isAlive ?? pidAlive
  const out: LiveStateEntry<LiveStateFile | RedactedLiveStateFile>[] = []
  let names: string[]
  try { names = await fsp.readdir(dir) } catch { return out }
  for (const name of names) {
    const m = /^(\d+)\.json$/.exec(name)
    if (!m) continue
    const pid = Number(m[1])
    const path = join(dir, name)
    try {
      const state = JSON.parse(await fsp.readFile(path, 'utf-8')) as LiveStateFile
      if (state === null || typeof state !== 'object' || !Array.isArray(state.sessions)) continue
      if (!Number.isSafeInteger(pid) || pid <= 0 || state.pid !== pid) continue
      const alive = isAlive(pid)
      const fresh = alive && typeof state.lastUpdated === 'number' && now - state.lastUpdated <= LIVE_STALE_AFTER_MS
      out.push({ pid, path, state: opts.redact === true ? redactLiveState(state) : state, alive, fresh })
    } catch { /* vanished / partial / broken */ }
  }
  return out.sort((a, b) => a.pid - b.pid)
}
