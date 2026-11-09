/**
 * Self-watch controller — drives the approve-only watch of the notify target
 * (manager) behind a SelfWatchLock.
 *
 *   tick()  : called at startup and on every sync period. If not yet active,
 *             tries the lock; on success builds + starts the approve-only
 *             monitor for the manager (takeover when the previous holder died).
 *   stop()  : stops the monitor (if any) and releases the lock.
 *
 * Extracted from runMonitor so the lock/takeover wiring is unit-testable.
 */
import type { SelfWatchLock } from './selfWatchLock.js'

export interface StartableMonitor {
  start(): Promise<void>
  stop(): void
  reconnect?(): Promise<void>
}

export type SelfWatchStatus = 'active' | 'standby'

export interface SelfWatchControllerOptions {
  lock: SelfWatchLock
  /** Build the approve-only monitor for [session]. */
  build: (sessions: string[]) => StartableMonitor
  /** Called after the status changed (e.g. persist daemon state). */
  onChange?: (status: SelfWatchStatus) => void
  log?: (msg: string) => void
  error?: (msg: string) => void
}

export interface SelfWatchController {
  readonly session: string
  tick(): void
  stop(): void
  status(): SelfWatchStatus
  monitor(): StartableMonitor | null
}

export function createSelfWatchController(opts: SelfWatchControllerOptions): SelfWatchController {
  const { lock } = opts
  const log = opts.log ?? (() => {})
  const error = opts.error ?? (() => {})
  let mon: StartableMonitor | null = null
  let stopped = false

  return {
    session: lock.session,
    status: () => (mon ? 'active' : 'standby'),
    monitor: () => mon,
    tick(): void {
      if (stopped) return
      if (mon) {
        // Holder re-validation (QA MED-6): another daemon may own the lock now.
        if (lock.tryAcquire()) return
        error(`[SELF-WATCH] ${lock.session}: lock lost — stopping this daemon's self-watch`)
        mon.stop()
        mon = null
        opts.onChange?.('standby')
        return
      }
      let started: StartableMonitor
      try {
        if (!lock.tryAcquire()) return
        started = mon = opts.build([lock.session])
      } catch (e) {
        lock.release()
        mon = null
        error(`[SELF-WATCH] ${e instanceof Error ? e.message : String(e)}`)
        return
      }
      log(`[SELF-WATCH] ${lock.session}: watching (rules + bot per strategy, manager guard; lock ${lock.path})`)
      opts.onChange?.('active')
      started.start().catch((e: Error) => {
        error(`[SELF-WATCH] start failed: ${e?.message ?? String(e)} — releasing the lock so another daemon can take over`)
        // Only undo if this attempt is still the current one.
        if (mon === started) {
          try { started.stop() } catch { /* best effort */ }
          mon = null
          lock.release()
          opts.onChange?.('standby')
        }
      })
    },
    stop(): void {
      stopped = true
      mon?.stop()
      mon = null
      lock.release()
    },
  }
}
