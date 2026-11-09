/**
 * smon state management
 *
 * Tracks running smon instances via PID files
 * Location: ~/.ist/smon/<pid>.json
 */

import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, unlinkSync, renameSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const STATE_DIR = join(homedir(), '.ist', 'smon')

export interface SmonState {
  pid: number
  /**
   * Sessions this daemon watches now. On disk, a current daemon (with `entries`)
   * also lists its explicit entries on standby, so a 0.10.4 reader (which only
   * looks at `sessions`) sees the explicit registration and yields (MED-A). This
   * version replaces it on read with `watchingSessions()` (see readInstanceEntries).
   */
  sessions: string[]
  patterns?: string[]  // Original patterns for dynamic session detection
  notifySession: string
  startedAt: number
  interval: number
  /** 'watch' (default, approval daemon) | 'collector' (read-only prompt collector). */
  kind?: 'watch' | 'collector'
  /** Daemon-level notify-only ('cli' | 'config'), false/absent = normal. */
  notifyOnly?: 'cli' | 'config' | false
  /** Strategy this daemon applies (absent ⇒ legacy daemon). */
  strategy?: string
  /** Where it came from: -s given | config.json defaultStrategy | built-in 'deterministic'. */
  strategySource?: 'explicit' | 'config-default' | 'built-in-default'
  /** smon-cli version of the daemon (absent ⇒ legacy daemon). */
  version?: string
  /** Safety features this daemon enforces (see SMON_SAFETY_FEATURES). */
  features?: string[]
  /** Session roles (absent ⇒ legacy daemon: every session runs as `both`). */
  roles?: SmonRoles
  /** IST_SESSION of the shell that launched the daemon (owner for `stop --all` when there is no notify target). */
  startedBy?: string
  /** Absolute path of this daemon's log file (daemon mode; absent when running in the foreground). */
  logFile?: string
  /**
   * Watch registrations (pattern-based live watch, 2026-10-25). Absent ⇒ legacy
   * daemon (startup expansion; every listed session counts as explicit).
   * Ownership across daemons: a session belongs to the daemon whose matching
   * entry has the earliest `registeredAt` (ties: lower pid).
   */
  entries?: SmonWatchEntries
  /** /proc/<pid>/stat start field of the daemon (pid-reuse guard; absent where /proc is unavailable). */
  procStart?: string
}

export interface SmonWatchEntries {
  /** Wildcard patterns: remembered for the daemon's lifetime; `sessions` = running matches this daemon watches now. */
  patterns: { pattern: string; registeredAt: number; sessions: string[] }[]
  /** Explicit (one-shot) sessions still registered; an entry is dropped once its session stops. */
  explicit: { session: string; registeredAt: number; watching: boolean }[]
}

export interface SmonRoles {
  /** Role of the CLI-listed sessions/patterns; null = this daemon has only approve-only sessions. */
  primary: 'both' | 'notify' | null
  /** Sessions watched with role approve (explicit; self-watch excluded). */
  approve: string[]
  /** Approve-only watch of the notify target: active = this daemon holds the lock; standby = another daemon (or nobody yet). */
  selfWatch?: { session: string; status: 'active' | 'standby' }
}

/**
 * Safety features a current daemon enforces. `smon status` warns about any
 * running daemon that does not list them: every daemon runs inbox delivery for
 * ALL sessions, so one legacy daemon can still type into a notify-only session
 * or into a pane showing a permission prompt (QA LOW-5c).
 */
export const SMON_SAFETY_FEATURES = ['notify-only-marker', 'inbox-prompt-guard', 'session-name-normalization'] as const

/** Version of this smon-cli build (best effort; 'unknown' if unreadable). */
export const SMON_CLI_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8'))
    return typeof pkg.version === 'string' ? pkg.version : 'unknown'
  } catch {
    return 'unknown'
  }
})()

/**
 * This daemon's log path, handed over by the launching `-d` parent via
 * SMON_LOG_FILE. Read once and removed from process.env so it is not inherited
 * by anything this daemon spawns (a nested foreground smon must not claim it).
 */
let ownLogFile: string | undefined
let ownLogFileTaken = false
export function takeOwnLogFile(): string | undefined {
  if (!ownLogFileTaken) {
    ownLogFileTaken = true
    const v = process.env.SMON_LOG_FILE
    ownLogFile = v && v.trim() ? v : undefined
    delete process.env.SMON_LOG_FILE
  }
  return ownLogFile
}

function ensureStateDir(): void {
  if (!existsSync(STATE_DIR)) {
    mkdirSync(STATE_DIR, { recursive: true })
  }
}

function getStatePath(pid: number): string {
  return join(STATE_DIR, `${pid}.json`)
}

/**
 * Check if a process is still running
 */
function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Save current smon state
 */
export function saveState(state: Omit<SmonState, 'pid' | 'startedAt'>): void {
  ensureStateDir()
  const fullState: SmonState = {
    ...state,
    pid: process.pid,
    startedAt: Date.now(),
    ...(ownProcStart !== null ? { procStart: ownProcStart } : {}),
  }
  // Atomic (QA fix1 HIGH-2): write a temp file, then rename over the state file —
  // readers never see a torn / empty file. The temp name does not match <pid>.json.
  const target = getStatePath(process.pid)
  const tmp = join(STATE_DIR, `.${process.pid}.json.tmp-${Math.random().toString(36).slice(2, 10)}`)
  try {
    writeFileSync(tmp, JSON.stringify(fullState, null, 2))
    renameSync(tmp, target)
  } catch (e) {
    try { unlinkSync(tmp) } catch { /* not created */ }
    throw e
  }
}

/**
 * Field 22 of /proc/<pid>/stat (process start, clock ticks since boot), or null
 * where /proc is unavailable. Recorded in the state file: a live pid whose start
 * differs is a REUSED pid → the daemon is dead (QA fix1 LOW).
 */
export function readProcStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    return rest[19] ?? null
  } catch {
    return null
  }
}
const ownProcStart = readProcStart(process.pid)

/** pid alive AND (when recorded) still the same process. */
function isSameProcessRunning(pid: number, procStart: unknown, procStartOf: (pid: number) => string | null = readProcStart): boolean {
  if (!isProcessRunning(pid)) return false
  if (typeof procStart !== 'string' || !procStart) return true
  const now = procStartOf(pid)
  return now === null || now === procStart
}

/**
 * Remove state file on exit
 */
export function cleanupState(): void {
  const path = getStatePath(process.pid)
  if (existsSync(path)) {
    unlinkSync(path)
  }
}

/**
 * List all running smon instances
 * Cleans up stale entries automatically
 */
export function listRunningInstances(): SmonState[] {
  ensureStateDir()

  const instances: SmonState[] = []
  for (const entry of readInstanceEntries()) {
    if (entry.state && entry.alive) {
      instances.push(entry.state)
    } else if (!entry.state && entry.alive) {
      // Unparseable while its pid lives (QA fix1 HIGH-2): a torn read of an older,
      // non-atomic writer, or a file being replaced — skip it this read, never delete.
      continue
    } else {
      // Cleanup stale (dead PID) or corrupted entry
      try { unlinkSync(entry.file) } catch {}
    }
  }

  return instances
}

/** One state file in the smon state dir, as found on disk (nothing filtered or cleaned). */
export interface SmonStateEntry {
  /** Absolute path of the state file. */
  file: string
  /** PID from the state (from the file name when the file is unreadable). */
  pid: number
  /** `kill(pid, 0)` succeeded. Best effort: a recycled PID reads as alive. */
  alive: boolean
  /** Parsed state; null when the file is corrupt / unreadable (see `error`). */
  state: SmonState | null
  error?: string
}

/**
 * Read every state file WITHOUT cleaning anything up (read-only). Used by
 * `smon status --json` so dead / corrupt entries are reported, not hidden.
 */
export function readInstanceEntries(): SmonStateEntry[] {
  let files: string[]
  try {
    files = readdirSync(STATE_DIR).filter(f => /^\d+\.json$/.test(f))
  } catch {
    return []
  }
  const entries: SmonStateEntry[] = []
  for (const name of files) {
    const file = join(STATE_DIR, name)
    try {
      const raw: SmonState = JSON.parse(readFileSync(file, 'utf-8'))
      if (!raw || typeof raw.pid !== 'number') throw new Error('missing pid')
      // Current daemon: `sessions` on disk is the legacy-compatible superset (MED-A);
      // every reader of this version sees what the daemon actually watches.
      const state: SmonState = raw.entries && Array.isArray(raw.sessions) ? { ...raw, sessions: watchingSessions(raw) } : raw
      entries.push({ file, pid: state.pid, alive: isSameProcessRunning(state.pid, state.procStart), state })
    } catch (e) {
      const pid = parseInt(name, 10)
      entries.push({ file, pid, alive: isProcessRunning(pid), state: null, error: `corrupt state file: ${(e as Error).message}` })
    }
  }
  return entries
}

/**
 * Sessions a daemon watches now. Legacy daemon (no `entries`): its `sessions`.
 * Current daemon: pattern matches + explicit entries being watched + the active
 * self-watch — exactly what it watches (its on-disk `sessions` may also list
 * explicit entries on standby, for 0.10.4 readers). Pure.
 */
export function watchingSessions(st: Pick<SmonState, 'sessions' | 'entries' | 'roles'>): string[] {
  const e = st.entries
  if (!e) return st.sessions
  const sw = st.roles?.selfWatch
  return [...new Set([
    ...(e.patterns ?? []).flatMap((p) => p.sessions ?? []),
    ...(e.explicit ?? []).filter((x) => x.watching).map((x) => x.session),
    ...(sw && sw.status === 'active' ? [sw.session] : []),
  ])]
}

/**
 * True when `session` is in the daemon's state ONLY because the daemon
 * self-watches its notify target (role approve, lock-held) — i.e. it was not
 * listed by the user. Such a daemon must not be treated as "the watch for
 * <session>" by `smon stop <session>` (it is the manager's WORKER watch).
 */
export function isOnlySelfWatched(inst: Pick<SmonState, 'roles'>, session: string): boolean {
  const sw = inst.roles?.selfWatch
  return !!sw && sw.status === 'active' && sw.session === session && !(inst.roles?.approve ?? []).includes(session)
}

/** Sessions the user explicitly asked this daemon to watch (self-watch excluded). */
export function explicitSessions(inst: Pick<SmonState, 'sessions' | 'roles'>): string[] {
  return inst.sessions.filter((s) => !isOnlySelfWatched(inst, s))
}

/**
 * Find instances watching a specific session
 */
export function findInstancesBySession(session: string): SmonState[] {
  return listRunningInstances().filter(inst =>
    inst.sessions.includes(session) ||
    // explicit entry on standby (owned by an earlier registration for now)
    !!inst.entries?.explicit.some((e) => e.session === session) ||
    inst.sessions.some(s => {
      if (!s.includes('*')) return false
      const regex = new RegExp('^' + s.replace(/\*/g, '.*') + '$')
      return regex.test(session)
    })
  )
}

/**
 * Another daemon (not `selfPid`) EXPLICITLY watches `session` — a daemon that
 * only self-watches it (approve-only, behind the self-watch lock) does not
 * count. Used by the self-watch lock: an explicit watch makes self-watch yield.
 */
export function isExplicitlyWatchedElsewhere(
  session: string,
  selfPid: number = process.pid,
  find: (s: string) => SmonState[] = findInstancesBySession,
): boolean {
  return find(session).some((i) => i.pid !== selfPid && !isOnlySelfWatched(i, session))
}

/**
 * Duplicate-monitoring check for `smon watch` (before the daemon spawns).
 *   explicit       : sessions the new daemon will watch explicitly (both/notify/approve groups).
 *                    Only an EXPLICIT watcher elsewhere is a duplicate — a self-watch-only
 *                    daemon steps back to standby (B1, 2026-10-24).
 *   managerOnlySelf: a manager-only daemon's self-watch target. It has nothing else to
 *                    do, so ANY other watcher (explicit or active self-watch) refuses it.
 */
export function findDuplicateWatchers(
  explicit: string[],
  managerOnlySelf: string | null,
  find: (s: string) => SmonState[] = findInstancesBySession,
): { session: string; pid: number }[] {
  const out: { session: string; pid: number }[] = []
  for (const session of explicit) {
    for (const inst of find(session)) {
      if (isOnlySelfWatched(inst, session)) continue
      // A current daemon: only its EXPLICIT entries conflict — a session it holds
      // through a pattern goes to the earliest registration instead (no refusal).
      if (inst.entries && !inst.entries.explicit.some((e) => e.session === session)) continue
      out.push({ session, pid: inst.pid })
    }
  }
  if (managerOnlySelf) {
    for (const inst of find(managerOnlySelf)) out.push({ session: managerOnlySelf, pid: inst.pid })
  }
  return out
}

/**
 * Stop an smon instance by PID
 */
export function stopInstance(pid: number): boolean {
  try {
    process.kill(pid, 'SIGTERM')
    return true
  } catch {
    return false
  }
}

/**
 * Stop all smon instances
 */
export function stopAllInstances(): number {
  const instances = listRunningInstances()
  let stopped = 0

  for (const inst of instances) {
    if (stopInstance(inst.pid)) {
      stopped++
    }
  }

  return stopped
}

/**
 * Stop instances by notifySession
 * Used when IST_SESSION is set to limit scope to current session's watches
 */
/**
 * Does this daemon belong to session S for `smon stop --all` (run from S)?
 * Its notify target is S, or — for a role-approve daemon with no notify
 * target — it was launched from S.
 */
export function belongsToSession(inst: Pick<SmonState, 'notifySession' | 'startedBy'>, session: string): boolean {
  return inst.notifySession === session || (!inst.notifySession && inst.startedBy === session)
}

export function stopInstancesByNotifySession(notifySession: string): number {
  const instances = listRunningInstances().filter(
    inst => belongsToSession(inst, notifySession)
  )
  let stopped = 0

  for (const inst of instances) {
    if (stopInstance(inst.pid)) {
      stopped++
    }
  }

  return stopped
}

/**
 * Find instances by notifySession
 */
export function findInstancesByNotifySession(notifySession: string): SmonState[] {
  return listRunningInstances().filter(
    inst => belongsToSession(inst, notifySession)
  )
}
