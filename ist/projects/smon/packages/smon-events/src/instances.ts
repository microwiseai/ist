/**
 * Daemon instance file: ~/.ist/smon/<pid>.json (written by smon-cli at daemon
 * start, removed on stop). Types mirror smon-cli src/state/index.ts `SmonState`
 * (+ new optional `escalateTo`). Additive only; unknown fields are passed through.
 */

import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pidAlive } from './liveState.js'

export function defaultInstanceDir(): string {
  return join(homedir(), '.ist', 'smon')
}

export interface SmonInstanceRoles {
  /** Role of the CLI-listed sessions/patterns; null = this daemon has only approve-only sessions. */
  primary: 'both' | 'notify' | null
  /** Sessions watched with role approve (explicit; self-watch excluded). */
  approve: string[]
  /** Approve-only watch of the notify target: active = this daemon holds the lock; standby = another daemon (or nobody yet). */
  selfWatch?: { session: string; status: 'active' | 'standby' }
}

export interface SmonInstance {
  pid: number
  sessions: string[]
  /** Original patterns for dynamic session detection */
  patterns?: string[]
  notifySession: string
  /** epoch ms */
  startedAt: number
  interval: number
  /** 'watch' (default, approval daemon) | 'collector' (read-only prompt collector). */
  kind?: 'watch' | 'collector'
  /** Daemon-level notify-only ('cli' | 'config'), false/absent = normal. */
  notifyOnly?: 'cli' | 'config' | false
  /** Strategy this daemon applies (absent ⇒ legacy daemon). */
  strategy?: string
  /** 'explicit' (-s given) | 'config-default' | 'built-in-default'. */
  strategySource?: 'explicit' | 'config-default' | 'built-in-default'
  /** smon-cli version of the daemon (absent ⇒ legacy daemon). */
  version?: string
  /** Safety features this daemon enforces. */
  features?: string[]
  /** Session roles (absent ⇒ legacy daemon: every session runs as `both`). */
  roles?: SmonInstanceRoles
  /** IST_SESSION of the shell that launched the daemon. */
  startedBy?: string
  /** Absolute path of this daemon's log file (daemon mode). */
  logFile?: string
  /**
   * Where self-watch escalations go (new, optional; null = none). Written by
   * smon-cli > 0.10.4 (Phase B); absent on older daemons.
   */
  escalateTo?: string | null
  [key: string]: unknown
}

export interface InstanceEntry {
  /** pid from the file name */
  pid: number
  path: string
  instance: SmonInstance
  alive: boolean
}

export interface ReadInstancesOptions {
  /** default ~/.ist/smon */
  dir?: string
  /** default: process.kill(pid, 0) (EPERM counts as alive) */
  isAlive?: (pid: number) => boolean
  /** include files of dead pids (stale); default false */
  includeDead?: boolean
}

/**
 * Read `<digits>.json` files in the smon dir. Read-only: never deletes stale
 * files (smon-cli owns cleanup). Skipped: unparsable files and files whose
 * `pid` is not a positive integer equal to the file-name pid. Never throws.
 * Sorted by pid.
 */
export async function readInstances(opts: ReadInstancesOptions = {}): Promise<InstanceEntry[]> {
  const dir = opts.dir ?? defaultInstanceDir()
  const isAlive = opts.isAlive ?? pidAlive
  const out: InstanceEntry[] = []
  let names: string[]
  try { names = await fsp.readdir(dir) } catch { return out }
  for (const name of names) {
    const m = /^(\d+)\.json$/.exec(name)
    if (!m) continue
    const pid = Number(m[1])
    const path = join(dir, name)
    try {
      const instance = JSON.parse(await fsp.readFile(path, 'utf-8')) as SmonInstance
      if (instance === null || typeof instance !== 'object' || !Array.isArray(instance.sessions)) continue
      if (!Number.isSafeInteger(pid) || pid <= 0 || instance.pid !== pid) continue
      const alive = isAlive(pid)
      if (!alive && !opts.includeDead) continue
      out.push({ pid, path, instance, alive })
    } catch { /* vanished / partial / broken */ }
  }
  return out.sort((a, b) => a.pid - b.pid)
}
