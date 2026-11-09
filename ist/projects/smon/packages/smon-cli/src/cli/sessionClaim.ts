/**
 * Per-session watch claim — at most ONE daemon acts on a watched session.
 *
 * Lock file ~/.ist/smon/claims/<session>.lock, created / taken over / released with
 * exactly the self-watch lock mechanism (write-temp-then-link, takeover only under a
 * mutex, holder re-validation on every tick) — see selfWatchLock.ts.
 *
 * A daemon may hold the claim only while no other live daemon owns the session by
 * registration (earlier matching entry, see watchSet.ownerElsewhere); a holder that
 * finds an earlier owner releases it, and the owner takes it on its next pass.
 */
import { join } from 'path'
import { homedir } from 'os'
import { createSelfWatchLock, isValidSelfWatchSession, type SelfWatchLock, type SelfWatchLockOptions } from './selfWatchLock.js'

export function claimsDir(home: string = homedir()): string {
  return join(home, '.ist', 'smon', 'claims')
}

export interface SessionClaimsOptions {
  dir?: string
  pid?: number
  /** pid of another daemon that owns `session` by registration, or null. */
  ownerElsewhere: (session: string) => number | null
  log?: (msg: string) => void
  /** Passed through to the lock (tests). */
  lockOptions?: Partial<SelfWatchLockOptions>
}

export interface SessionClaims {
  claim(session: string): boolean
  release(session: string): void
  releaseAll(): void
  held(): string[]
  /** This daemon holds the claim on `session` now. */
  isHeld(session: string): boolean
  /** `session` is managed through claims in this daemon (a claim was ever attempted). */
  known(session: string): boolean
}

export function createSessionClaims(opts: SessionClaimsOptions): SessionClaims {
  const locks = new Map<string, SelfWatchLock>()
  const log = opts.log ?? (() => {})
  const lockFor = (session: string): SelfWatchLock | null => {
    let l = locks.get(session)
    if (!l) {
      if (!isValidSelfWatchSession(session)) return null
      l = createSelfWatchLock(session, {
        ...opts.lockOptions,
        dir: opts.dir ?? claimsDir(),
        pid: opts.pid,
        label: 'CLAIM',
        yieldReason: 'owned by an earlier registration of another daemon',
        isWatchedElsewhere: (s) => opts.ownerElsewhere(s) !== null,
        log,
      })
      locks.set(session, l)
    }
    return l
  }
  return {
    claim(session) {
      const l = lockFor(session)
      if (!l) {
        log(`[CLAIM] ${session}: not a valid session name for a claim — not watched`)
        return false
      }
      return l.tryAcquire()
    },
    release(session) {
      locks.get(session)?.release()
    },
    releaseAll() {
      for (const l of locks.values()) l.release()
    },
    held: () => [...locks.values()].filter((l) => l.held()).map((l) => l.session),
    isHeld: (session) => locks.get(session)?.held() === true,
    known: (session) => locks.has(session),
  }
}
