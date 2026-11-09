/**
 * Per-target input lock, shared by every process that runs this CLI.
 *
 * Two actors (e.g. a manager's manual `key` and smon's `key`) can both pass their dialog checks
 * within ~0.2s and both press keys; one keystroke then lands in the input box (seen 2026-10-20).
 * The in-process re-check cannot stop that, so every command that types into a session (send,
 * submit, cancel, key, approve, approve-key) holds this lock while it inputs.
 *
 *   <dir>/<tmuxSession>.lock      dir = $IST_MESSENGER_LOCK_DIR or ~/.ist/messenger/locks
 *
 * - Taken with O_EXCL create; the file holds {"pid","cmd","ts"} (JSON).
 * - Busy: poll every 50ms until `timeoutMs` → LockTimeout (the CLI exits 6, reason lock-timeout).
 * - Stale: the holder's pid is gone, or the lock is older than STALE_MS → removed and retried.
 * - Release: removed only if it still holds our pid (never someone else's lock).
 */

import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

export const STALE_MS = 120_000
export const POLL_MS = 50
/** A lock file that is still empty/unparseable after this long is a leftover (crash mid-write) */
export const UNREADABLE_STALE_MS = 5_000

export class LockTimeout extends Error {
  constructor(public readonly path: string, public readonly holder: LockInfo | null, public readonly waitMs: number) {
    super(`input lock busy: ${path}${holder ? ` (held by pid ${holder.pid}, ${holder.cmd})` : ''}`)
    this.name = 'LockTimeout'
  }
}

export interface LockInfo {
  pid: number
  cmd: string
  ts: number
}

export interface HeldLock {
  path: string
  /** ms spent waiting for the lock (0 when free) */
  waitMs: number
  release(): void
}

export function lockDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.IST_MESSENGER_LOCK_DIR || join(homedir(), '.ist', 'messenger', 'locks')
}

export function lockPath(tmuxSession: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(lockDir(env), `${tmuxSession.replace(/[^A-Za-z0-9._-]/g, '_')}.lock`)
}

function readHolder(path: string): LockInfo | null {
  try {
    const j = JSON.parse(readFileSync(path, 'utf-8'))
    return typeof j?.pid === 'number' ? { pid: j.pid, cmd: String(j.cmd ?? ''), ts: Number(j.ts ?? 0) } : null
  } catch {
    return null
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM' // exists, not ours
  }
}

export interface AcquireOptions {
  timeoutMs: number
  cmd: string
  env?: NodeJS.ProcessEnv
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/** Take the lock for `tmuxSession`, waiting up to `timeoutMs`. */
export async function acquireInputLock(tmuxSession: string, opts: AcquireOptions): Promise<HeldLock> {
  const now = opts.now ?? Date.now
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const path = lockPath(tmuxSession, opts.env)
  mkdirSync(lockDir(opts.env), { recursive: true })
  const t0 = now()
  for (;;) {
    try {
      const fd = openSync(path, 'wx')
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, cmd: opts.cmd, ts: now() }))
      } finally {
        closeSync(fd)
      }
      const waitMs = now() - t0
      return {
        path,
        waitMs,
        release: () => {
          try {
            if (readHolder(path)?.pid === process.pid) unlinkSync(path)
          } catch { /* already gone */ }
        },
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
    const holder = readHolder(path)
    // Dead or too old → reclaim. Unreadable: being written right now, unless it stayed so
    // for UNREADABLE_STALE_MS (a crash between create and write).
    let unreadableStale = false
    if (!holder) {
      try { unreadableStale = Date.now() - statSync(path).mtimeMs > UNREADABLE_STALE_MS } catch { continue }
    }
    if (unreadableStale || (holder && (!alive(holder.pid) || now() - holder.ts > STALE_MS))) {
      try { unlinkSync(path) } catch { /* raced with another reclaimer */ }
      continue
    }
    if (now() - t0 >= opts.timeoutMs) throw new LockTimeout(path, holder, now() - t0)
    await sleep(POLL_MS)
  }
}
