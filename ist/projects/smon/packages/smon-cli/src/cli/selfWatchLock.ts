/**
 * Self-watch lock — at most ONE daemon watches a given manager session with
 * role `approve` ("self-watch"), however many `smon watch … -n M --self-watch`
 * daemons run.
 *
 * Lock file: ~/.ist/smon/self-watch/<M>.lock = {"pid":…, "at":…}
 *
 * Atomicity (QA MED-6):
 *   - CREATE is write-temp-then-link(): the content is complete before the lock
 *     name exists, and link() fails with EEXIST if the name is taken — there is
 *     never an empty/partial lock file visible to other daemons.
 *   - An unreadable/empty lock is treated as held by a LIVE owner; only when it
 *     is older than `unreadableStaleMs` (default 30s) is it considered stale.
 *   - TAKEOVER of a stale lock (owner dead, or unreadable+old) happens only
 *     while holding a short-lived mutex `<M>.lock.takeover` (also created by
 *     link()). Inside the mutex the owner is re-checked, the stale lock removed
 *     and our lock created. A lock file is only ever REPLACED under the mutex;
 *     outside it, it can only be created when absent (link) or removed by its
 *     live owner — so the re-check inside the mutex cannot be invalidated.
 *     A mutex left by a crashed daemon is ignored after `mutexStaleMs` (10s).
 *   - Holders re-validate on every tick (tryAcquire while held) and drop a lock
 *     that no longer names them.
 *   - a manager session explicitly watched by another daemon is never taken, and a
 *     holder releases it as soon as another daemon watches it explicitly (B1).
 *   - the holder releases on shutdown; other live daemons retry periodically.
 */
import { randomBytes } from 'crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const SAFE = /^[A-Za-z0-9._-]+$/

export interface SelfWatchLockOptions {
  dir?: string
  pid?: number
  isAlive?: (pid: number) => boolean
  /**
   * Another daemon (not this pid) explicitly watches the session. Checked before
   * acquiring AND while held: an explicit watch makes the holder yield (release → standby).
   */
  isWatchedElsewhere?: (session: string) => boolean
  /** Diagnostics for otherwise-silent failures. */
  log?: (msg: string) => void
  /** Age after which an unreadable/empty lock counts as stale (ms). */
  unreadableStaleMs?: number
  /** Age after which a leftover takeover mutex is ignored (ms). */
  mutexStaleMs?: number
  now?: () => number
  /** Test hook: runs after the lock was judged stale, before the takeover. */
  beforeTakeover?: () => void
  /** Log tag (default 'SELF-WATCH'; the per-session watch claim uses 'CLAIM'). */
  label?: string
  /** Wording of the yield log line (default: 'now watched explicitly by another daemon'). */
  yieldReason?: string
}

export interface SelfWatchLock {
  readonly session: string
  readonly path: string
  tryAcquire(): boolean
  release(): void
  held(): boolean
}

export function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export function selfWatchDir(home: string = homedir()): string {
  return join(home, '.ist', 'smon', 'self-watch')
}

export function isValidSelfWatchSession(session: string): boolean {
  return SAFE.test(session) && !session.includes('..')
}

type OwnerState = 'absent' | 'mine' | 'live' | 'stale'

/**
 * pid of a live daemon OTHER than `selfPid` that holds the self-watch lock of
 * `session`, or null. An unreadable lock counts as held (by pid 0) — it is created
 * atomically, so that is a lock being replaced. Read-only (QA fix1 MED-2: a claimer
 * must not act on a manager while another daemon still self-watches it).
 */
export function selfWatchHolder(
  session: string,
  opts: { dir?: string; selfPid?: number; isAlive?: (pid: number) => boolean } = {},
): number | null {
  if (!isValidSelfWatchSession(session)) return null
  const path = join(opts.dir ?? selfWatchDir(), `${session}.lock`)
  if (!existsSync(path)) return null
  let pid: number | undefined
  try {
    const o = JSON.parse(readFileSync(path, 'utf8'))
    pid = typeof o?.pid === 'number' ? o.pid : undefined
  } catch {
    pid = undefined
  }
  if (pid === undefined) return existsSync(path) ? 0 : null
  if (pid === (opts.selfPid ?? process.pid)) return null
  return (opts.isAlive ?? defaultIsAlive)(pid) ? pid : null
}

export function createSelfWatchLock(session: string, opts: SelfWatchLockOptions = {}): SelfWatchLock {
  if (!isValidSelfWatchSession(session)) throw new Error(`invalid session name for self-watch lock: ${session}`)
  const dir = opts.dir ?? selfWatchDir()
  const pid = opts.pid ?? process.pid
  const isAlive = opts.isAlive ?? defaultIsAlive
  const log = opts.log ?? (() => {})
  const label = opts.label ?? 'SELF-WATCH'
  const now = opts.now ?? Date.now
  const unreadableStaleMs = opts.unreadableStaleMs ?? 30_000
  const mutexStaleMs = opts.mutexStaleMs ?? 10_000
  const path = join(dir, `${session}.lock`)
  const mutexPath = `${path}.takeover`
  let isHeld = false

  const code = (e: unknown) => (e as NodeJS.ErrnoException)?.code
  const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))

  /** Write-temp-then-link: never exposes a partial file; false if the name exists. */
  function atomicCreate(target: string): boolean {
    const tmp = `${target}.tmp.${pid}.${randomBytes(4).toString('hex')}`
    writeFileSync(tmp, JSON.stringify({ pid, at: new Date(now()).toISOString() }))
    try {
      linkSync(tmp, target)
      return true
    } catch (e) {
      if (code(e) === 'EEXIST') return false
      throw e
    } finally {
      try { unlinkSync(tmp) } catch (e) { log(`[${label}] ${session}: cleanup ${tmp}: ${msg(e)}`) }
    }
  }

  function readPid(p: string): number | undefined {
    try {
      const o = JSON.parse(readFileSync(p, 'utf8'))
      return typeof o?.pid === 'number' ? o.pid : undefined
    } catch {
      return undefined
    }
  }

  function ageMs(p: string): number | undefined {
    try { return now() - statSync(p).mtimeMs } catch { return undefined }
  }

  function ownerState(p: string): OwnerState {
    if (!existsSync(p)) return 'absent'
    const owner = readPid(p)
    if (owner === undefined) {
      const age = ageMs(p)
      if (age === undefined) return 'absent' // vanished between checks
      return age > unreadableStaleMs ? 'stale' : 'live' // being written / unknown → assume live
    }
    if (owner === pid) return 'mine'
    return isAlive(owner) ? 'live' : 'stale'
  }

  function acquireMutex(): boolean {
    if (atomicCreate(mutexPath)) return true
    const age = ageMs(mutexPath)
    const holder = readPid(mutexPath)
    const dead = holder !== undefined && holder !== pid && !isAlive(holder)
    if (age !== undefined && (age > mutexStaleMs || dead)) {
      log(`[${label}] ${session}: removing leftover takeover mutex (${dead ? `holder ${holder} dead` : `age ${Math.round(age)}ms`})`)
      try { unlinkSync(mutexPath) } catch { /* raced */ }
      return atomicCreate(mutexPath)
    }
    return false
  }

  function releaseMutex(): void {
    try {
      if (readPid(mutexPath) === pid) unlinkSync(mutexPath)
    } catch (e) {
      log(`[${label}] ${session}: releasing takeover mutex failed: ${msg(e)}`)
    }
  }

  function takeOverStale(): boolean {
    if (!acquireMutex()) return false
    try {
      const st = ownerState(path) // re-check under the mutex
      if (st === 'mine') return true
      if (st === 'live') return false
      if (st === 'stale') {
        try { unlinkSync(path) } catch (e) { if (code(e) !== 'ENOENT') throw e }
      }
      return atomicCreate(path)
    } finally {
      releaseMutex()
    }
  }

  function release(): void {
    if (!isHeld) return
    isHeld = false
    try {
      if (readPid(path) === pid) unlinkSync(path)
    } catch (e) {
      log(`[${label}] ${session}: release failed: ${msg(e)}`)
    }
  }

  return {
    session,
    path,
    held: () => isHeld,
    tryAcquire(): boolean {
      if (isHeld) {
        // Re-validate: someone may have removed/replaced the file.
        if (readPid(path) !== pid) {
          log(`[${label}] ${session}: lock no longer names this daemon — dropping`)
          isHeld = false
          return false
        }
        if (opts.isWatchedElsewhere?.(session)) {
          log(`[${label}] ${session}: ${opts.yieldReason ?? 'now watched explicitly by another daemon'} — releasing the lock (standby)`)
          release()
          return false
        }
        return true
      }
      if (opts.isWatchedElsewhere?.(session)) return false
      try {
        mkdirSync(dir, { recursive: true })
        if (atomicCreate(path)) return (isHeld = true)
        const st = ownerState(path)
        if (st === 'mine') return (isHeld = true)
        if (st === 'live') return false
        opts.beforeTakeover?.()
        if (takeOverStale()) return (isHeld = true)
        return false
      } catch (e) {
        log(`[${label}] ${session}: acquire failed: ${msg(e)}`)
        return false
      }
    },
    release,
  }
}
