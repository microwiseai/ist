/**
 * Singleton lock for `smon prompts collect` (~/.ist/smon/collector.pid).
 *
 * Content: "<pid> <starttime>" (starttime = field 22 of /proc/<pid>/stat), so a
 * recycled PID of an unrelated process is not mistaken for a live collector.
 * Content without a starttime (older format / no /proc) falls back to a
 * pid-only liveness check.
 *
 * Acquire:
 *   1. fresh lock: write a temp file, link() it to the lock path (atomic, fails
 *      if the lock exists);
 *   2. existing lock held by a live collector → { ok: false, pid };
 *   3. stale lock (dead / recycled / empty / unreadable): take over only while
 *      holding an O_EXCL takeover mutex (`<lock>.takeover`), re-check under the
 *      mutex, then rename() the temp file over the lock (atomic replace). Two
 *      processes racing a stale lock can no longer both win.
 *   Anything unexpected → { ok: false } (never "success without the lock").
 */

import {
  openSync, writeSync, closeSync, readFileSync, unlinkSync, mkdirSync,
  linkSync, renameSync, statSync, writeFileSync,
} from 'fs'
import { join, dirname } from 'path'
import { homedir } from 'os'

const TAKEOVER_STALE_MS = 10_000

export function collectorLockPath(): string {
  return join(homedir(), '.ist', 'smon', 'collector.pid')
}

/** Process start time (clock ticks since boot) from /proc, or null. */
export function procStartTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
    // comm (field 2) may contain spaces/parens → split after the LAST ')'
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    // rest[0] is field 3 (state) → field 22 is rest[19]
    return rest[19] ?? null
  } catch {
    return null
  }
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e: any) {
    return e?.code === 'EPERM'
  }
}

interface Holder { pid: number; start: string | null }

function readHolder(file: string): Holder | null {
  try {
    const [p, s] = readFileSync(file, 'utf-8').trim().split(/\s+/, 2)
    const pid = parseInt(p, 10)
    return Number.isInteger(pid) && pid > 0 ? { pid, start: s || null } : null
  } catch {
    return null
  }
}

/** Is the recorded holder a live process AND the same process (start time match)? */
function holderAlive(h: Holder | null): boolean {
  if (!h || !pidAlive(h.pid)) return false
  if (!h.start) return true // legacy / no /proc: pid-only
  const now = procStartTime(h.pid)
  return now === null ? true : now === h.start
}

/** PID of a live collector holding the lock, or null. */
export function runningCollectorPid(file = collectorLockPath()): number | null {
  const h = readHolder(file)
  return holderAlive(h) ? h!.pid : null
}

/** ok:false with pid=0 means "another collector is starting / lock busy". */
export type LockResult = { ok: true } | { ok: false; pid: number }

function lockContent(pid: number): string {
  const start = procStartTime(pid)
  return start ? `${pid} ${start}` : String(pid)
}

function tryUnlink(f: string): void {
  try { unlinkSync(f) } catch { /* ignore */ }
}

/** Acquire the lock for `pid` (default: this process). */
export function acquireCollectorLock(pid = process.pid, file = collectorLockPath()): LockResult {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${pid}.${Date.now()}.tmp`
  const mutex = `${file}.takeover`
  try {
    writeFileSync(tmp, lockContent(pid), { mode: 0o600 })

    // 1. fresh lock (atomic create-if-absent)
    try {
      linkSync(tmp, file)
      return { ok: true }
    } catch (e: any) {
      if (e?.code !== 'EEXIST') return { ok: false, pid: 0 }
    }

    // 2. live holder?
    const holder = readHolder(file)
    if (holder && holder.pid === pid) return { ok: true }
    if (holderAlive(holder)) return { ok: false, pid: holder!.pid }

    // 3. stale → takeover under an O_EXCL mutex
    let fd: number
    try {
      fd = openSync(mutex, 'wx', 0o600)
    } catch (e: any) {
      if (e?.code !== 'EEXIST') return { ok: false, pid: 0 }
      // A crashed takeover leaves the mutex behind: clear it if old, else back off.
      try {
        if (Date.now() - statSync(mutex).mtimeMs > TAKEOVER_STALE_MS) tryUnlink(mutex)
      } catch { /* ignore */ }
      return { ok: false, pid: 0 }
    }
    try {
      writeSync(fd, String(pid))
      closeSync(fd)
      const again = readHolder(file) // re-check under the mutex
      if (holderAlive(again) && again!.pid !== pid) return { ok: false, pid: again!.pid }
      renameSync(tmp, file) // atomic replace
      return { ok: true }
    } finally {
      tryUnlink(mutex)
    }
  } catch {
    return { ok: false, pid: 0 }
  } finally {
    tryUnlink(tmp)
  }
}

/** Release the lock if this process (or `pid`) holds it. */
export function releaseCollectorLock(pid = process.pid, file = collectorLockPath()): void {
  const h = readHolder(file)
  if (h && h.pid === pid) tryUnlink(file)
}
