/**
 * TokenProducerSupervisor — §3.5 "detector-agent supervises lifecycle" (option A).
 *
 * Pure process lifecycle ONLY: spawn the token-producer child on start, respawn
 * it if it dies, kill it on stop. This structurally prevents a silent producer
 * outage (the 2026-05-31 stall) without the detector taking on ANY token /
 * provider / bucketing / data logic — that all stays in the producer. Keeping the
 * detector side-effect minimal is the whole point of this split.
 *
 * Cross-platform: uses node:child_process.spawn; liveness is tracked via the
 * child's own 'exit'/'error' events (no platform-specific signal probing).
 * `spawnFn` is injectable so the supervisor is unit-tested without real processes.
 */
import { spawn, type ChildProcess } from 'node:child_process'

/** Minimal handle over a supervised child (injectable surface for tests). */
export interface SupervisedChild {
  readonly pid: number | undefined
  /** True while the process is believed to be running. */
  alive(): boolean
  /** Best-effort terminate; never throws. */
  kill(): void
}

export type SpawnFn = (command: string, args: string[]) => SupervisedChild

/** Default spawn: a detached-from-data child whose liveness follows its exit event. */
const defaultSpawn: SpawnFn = (command, args) => {
  const child: ChildProcess = spawn(command, args, { stdio: 'ignore' })
  let exited = false
  child.on('exit', () => { exited = true })
  child.on('error', () => { exited = true })
  return {
    get pid() { return child.pid },
    alive: () => !exited && child.pid !== undefined,
    kill: () => { try { child.kill() } catch { /* already gone */ } },
  }
}

export interface TokenProducerSupervisorOptions {
  /** Producer executable / command to run. */
  command: string
  args?: string[]
  /** Ensure-running check cadence (ms). Default 30s. */
  checkIntervalMs?: number
  /** Injectable spawn (defaults to node:child_process.spawn). */
  spawnFn?: SpawnFn
  log?: (msg: string) => void
}

export class TokenProducerSupervisor {
  private child: SupervisedChild | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private stopped = false
  private readonly command: string
  private readonly args: string[]
  private readonly checkIntervalMs: number
  private readonly spawnFn: SpawnFn
  private readonly log: (msg: string) => void

  constructor(opts: TokenProducerSupervisorOptions) {
    this.command = opts.command
    this.args = opts.args ?? []
    this.checkIntervalMs = opts.checkIntervalMs ?? 30_000
    this.spawnFn = opts.spawnFn ?? defaultSpawn
    this.log = opts.log ?? (() => {})
  }

  /** Spawn the producer and begin the ensure-running watch. Idempotent. */
  start(): void {
    if (this.timer) return
    this.stopped = false
    this.ensureRunning()
    this.timer = setInterval(() => this.ensureRunning(), this.checkIntervalMs)
    // Don't keep the event loop alive solely for this watch.
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  /** (Re)spawn the producer if it is not currently alive. */
  ensureRunning(): void {
    if (this.stopped) return
    if (this.child && this.child.alive()) return
    const respawn = this.child !== null
    this.child = this.spawnFn(this.command, this.args)
    this.log(`[token-producer] ${respawn ? 'respawned' : 'spawned'} (pid ${this.child.pid ?? '?'})`)
  }

  /** Stop watching and kill the child. Idempotent. */
  stop(): void {
    this.stopped = true
    if (this.timer) { clearInterval(this.timer); this.timer = null }
    if (this.child) { this.child.kill(); this.child = null }
  }

  /** Current child pid (for diagnostics/tests). */
  get pid(): number | undefined {
    return this.child?.pid
  }
}
