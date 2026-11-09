/**
 * Watchdog — keepalive/auto-restart for the router (R4 / PoC method B).
 *
 * The watchdog owns the router's lifecycle — spawns it, and RESPAWNS it on death. Combined with the
 * persistent registry + reattach, a router restart RECOVERS sessions instead of losing them.
 *
 * Exit-code policy (W-A A3, design §2.1/§2.4), when the spawner reports the exit code:
 *   - EXIT_CODES.DONE (0)             → the router finished on purpose (shutdown all, idle): stop.
 *   - EXIT_CODES.ALREADY_RUNNING (75) → another router owns the pipe: stop (no respawn loop).
 *   - anything else (crash, RESTART)  → respawn. A 6th respawn within 10 s is delayed (2 s, doubling
 *     up to 60 s) and logged; the backoff resets once a router stays up 10 s.
 * A spawner that returns only a pid is supervised by polling liveness (`process.kill(pid,0)`), which
 * cannot see exit codes: it always respawns (pre-A3 behaviour).
 *
 * Pure/DI'd (spawn + liveness + clock injected) so it is unit-tested on Linux.
 */
import { EXIT_CODES } from './lifecycle.js'

/** A spawned target that reports its exit. */
export interface SpawnedTarget {
  pid: number
  onExit(cb: (code: number | null) => void): void
}

export interface WatchdogOptions {
  /** Spawn the target (the router). A bare pid = liveness polling only (no exit codes). */
  spawn: () => number | SpawnedTarget
  /** Liveness probe. Default: process.kill(pid, 0) (throws ESRCH if gone; EPERM = alive). */
  isAlive?: (pid: number) => boolean
  /** Poll interval for the timer-driven mode. Default 500ms. */
  intervalMs?: number
  /** Called once when the target exits with DONE / ALREADY_RUNNING: the watchdog stopped itself. */
  onDone?: (code: number) => void
  /** Clock (tests). Default Date.now. */
  now?: () => number
  onLog?: (line: string) => void
}

export interface RestartRecord {
  oldPid: number
  newPid: number
}

export const WATCHDOG_BURST = 5
export const WATCHDOG_BURST_WINDOW_MS = 10_000
export const WATCHDOG_BACKOFF_START_MS = 2_000
export const WATCHDOG_BACKOFF_MAX_MS = 60_000

export function defaultIsAlive(pid: number): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM' // exists but not ours → still alive
  }
}

export class Watchdog {
  private readonly spawnFn: WatchdogOptions['spawn']
  private readonly isAlive: (pid: number) => boolean
  private readonly intervalMs: number
  private readonly onDone: (code: number) => void
  private readonly now: () => number
  private readonly log: (line: string) => void
  private timer?: ReturnType<typeof setInterval>
  private respawnTimes: number[] = []
  /** Current backoff (0 = none). */
  backoffMs = 0
  /** While backing off: when the delayed respawn is due. */
  private waitUntil?: number
  private startedAt = 0
  /** pid → exit code reported by the spawner (exit-code mode). */
  private readonly exited = new Map<number, number | null>()

  currentPid?: number
  readonly restarts: RestartRecord[] = []
  /** Set once the watchdog stopped because of the target's exit code. */
  doneCode?: number

  constructor(opts: WatchdogOptions) {
    this.spawnFn = opts.spawn
    this.isAlive = opts.isAlive ?? defaultIsAlive
    this.intervalMs = opts.intervalMs ?? 500
    this.onDone = opts.onDone ?? (() => {})
    this.now = opts.now ?? Date.now
    this.log = opts.onLog ?? (() => {})
  }

  /** Boot the target and begin timer-driven supervision. */
  start(): void {
    this.currentPid = this.spawnTarget()
    this.log(`[watchdog] started target pid=${this.currentPid}`)
    this.timer = setInterval(() => this.checkOnce(), this.intervalMs)
    // Don't keep the event loop alive solely for the probe (real watchdog process stays up anyway).
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  private spawnTarget(): number {
    const t = this.spawnFn()
    this.startedAt = this.now()
    if (typeof t === 'number') return t
    t.onExit((code) => {
      this.exited.set(t.pid, code)
      if (t.pid === this.currentPid) this.checkOnce()
    })
    return t.pid
  }

  private isDown(pid: number | undefined): boolean {
    if (pid === undefined) return true
    return this.exited.has(pid) || !this.isAlive(pid)
  }

  /**
   * One supervision tick: if the target is down, stop (DONE/ALREADY_RUNNING) or respawn it (subject
   * to backoff). Returns the restart record if it respawned.
   */
  checkOnce(): RestartRecord | null {
    if (this.doneCode !== undefined) return null
    const now = this.now()
    if (!this.isDown(this.currentPid)) {
      if (this.backoffMs && now - this.startedAt >= WATCHDOG_BURST_WINDOW_MS) {
        this.backoffMs = 0
        this.log('[watchdog] target stable → backoff reset')
      }
      return null
    }
    const oldPid = this.currentPid ?? 0
    const code = this.exited.get(oldPid)
    if (code === EXIT_CODES.DONE || code === EXIT_CODES.ALREADY_RUNNING) {
      this.doneCode = code
      this.stop()
      this.log(`[watchdog] target ${oldPid} exited ${code} (${code === EXIT_CODES.DONE ? 'done' : 'another router is running'}) → watchdog stops`)
      this.onDone(code)
      return null
    }
    if (this.waitUntil !== undefined) {
      if (now < this.waitUntil) return null
    } else {
      const recent = this.respawnTimes.filter((t) => now - t < WATCHDOG_BURST_WINDOW_MS)
      if (recent.length >= WATCHDOG_BURST) {
        this.backoffMs = this.backoffMs ? Math.min(this.backoffMs * 2, WATCHDOG_BACKOFF_MAX_MS) : WATCHDOG_BACKOFF_START_MS
        this.waitUntil = now + this.backoffMs
        this.log(`[watchdog] target ${oldPid} down (code=${code ?? 'unknown'}), ${recent.length} respawns in ${WATCHDOG_BURST_WINDOW_MS / 1000}s → backing off ${this.backoffMs}ms`)
        return null
      }
    }
    this.waitUntil = undefined
    this.respawnTimes = [...this.respawnTimes.filter((t) => now - t < WATCHDOG_BURST_WINDOW_MS), now]
    this.exited.delete(oldPid)
    const newPid = this.spawnTarget()
    this.currentPid = newPid
    const rec = { oldPid, newPid }
    this.restarts.push(rec)
    this.log(`[watchdog] target ${oldPid} down (code=${code ?? 'unknown'}) → respawned ${newPid} (restarts=${this.restarts.length})`)
    return rec
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }
}
