/**
 * Gatekeeper singleton lock — ~/.ist/smon/gatekeeper.lock (passbook design §3.1).
 *
 *   { pid, procStart, startedAt, mode }   created with O_EXCL ('wx')
 *
 * A lock is LIVE when its pid exists and (where /proc is readable) its
 * procStart (field 22 of /proc/<pid>/stat) matches — a reused pid is stale.
 * A stale lock is removed and acquisition retried once. Never throws except
 * for unexpected fs errors on acquire (reported to the caller).
 */
import { existsSync, readFileSync, unlinkSync, writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

export type GatekeeperMode = 'shadow'

export interface GatekeeperLockInfo {
  pid: number
  procStart: string | null
  startedAt: string
  mode: GatekeeperMode
}

export interface LockDeps {
  home?: string
  pid?: number
  now?: () => Date
  /** Process start ticks (string) or null when unknown. */
  procStartOf?: (pid: number) => string | null
  isAlive?: (pid: number) => boolean
}

export function gatekeeperDir(home: string = homedir()): string {
  return join(home, '.ist', 'smon')
}

export function lockPath(home: string = homedir()): string {
  return join(gatekeeperDir(home), 'gatekeeper.lock')
}

export function statusPath(home: string = homedir()): string {
  return join(gatekeeperDir(home), 'gatekeeper.status.json')
}

export function readProcStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    // after ')' : field 3 is rest[0] → field 22 is rest[19]
    return rest[19] ?? null
  } catch {
    return null
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export function readLock(home: string = homedir()): GatekeeperLockInfo | null {
  try {
    const v = JSON.parse(readFileSync(lockPath(home), 'utf-8'))
    if (!v || typeof v.pid !== 'number') return null
    return v as GatekeeperLockInfo
  } catch {
    return null
  }
}

/** Is the lock held by a live gatekeeper process? */
export function isLockLive(info: GatekeeperLockInfo | null, deps: LockDeps = {}): boolean {
  if (!info) return false
  const alive = (deps.isAlive ?? pidAlive)(info.pid)
  if (!alive) return false
  if (!info.procStart) return true
  const now = (deps.procStartOf ?? readProcStart)(info.pid)
  return now === null || now === info.procStart
}

export type AcquireResult =
  | { ok: true; info: GatekeeperLockInfo; release: () => void; replacedStale: boolean }
  | { ok: false; holder: GatekeeperLockInfo | null; reason: string }

export function acquireLock(mode: GatekeeperMode, deps: LockDeps = {}): AcquireResult {
  const home = deps.home ?? homedir()
  const pid = deps.pid ?? process.pid
  const path = lockPath(home)
  mkdirSync(gatekeeperDir(home), { recursive: true })
  const info: GatekeeperLockInfo = {
    pid,
    procStart: (deps.procStartOf ?? readProcStart)(pid),
    startedAt: (deps.now ?? (() => new Date()))().toISOString(),
    mode,
  }
  let replacedStale = false
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, JSON.stringify(info, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      const release = () => {
        try {
          const cur = readLock(home)
          if (cur && cur.pid === pid && cur.startedAt === info.startedAt) unlinkSync(path)
        } catch { /* already gone */ }
      }
      return { ok: true, info, release, replacedStale }
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') throw e
      const holder = readLock(home)
      if (holder && isLockLive(holder, deps)) {
        return { ok: false, holder, reason: `a gatekeeper is already running (pid ${holder.pid}, ${holder.mode}, since ${holder.startedAt})` }
      }
      // stale (dead pid / reused pid / unreadable) → remove and retry once
      try { if (existsSync(path)) unlinkSync(path) } catch { /* race: retry decides */ }
      replacedStale = true
    }
  }
  return { ok: false, holder: readLock(home), reason: 'could not acquire the gatekeeper lock (another process raced for it)' }
}
