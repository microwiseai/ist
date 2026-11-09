/**
 * Recorded-process cleanup (replaces the `pkill -f 'node.*<session>'` safeguard).
 *
 * loggable-core kills ONLY a process it spawned itself and recorded: the background log streamer.
 * The record holds its pid plus its start time, captured right after spawn. Before killing, the
 * live process at that pid must (a) have the same start time — otherwise the pid was reused by
 * an unrelated process — and (b) carry this session's streamer marker in its command line.
 * The command line itself is NOT compared to a spawn-time snapshot: `node` may be resolved
 * through a wrapper/shim that exec()s the real binary (same pid, same start time, new cmdline).
 * Session-side processes (the CLI in the pane) are the backend's job (backend.killSession).
 *
 * Platform-agnostic (no OS branch): identity comes from /proc when present, else from `ps`
 * (macOS/BSD). Where neither exists (Windows) no identity can be read → nothing is ever killed by
 * this module; on win32 no streamer is spawned anyway (the supervisor host writes the log).
 *
 * Never throws. Every failure (gone / not ours / unreadable / mismatch) is an outcome, and the
 * caller's cleanup continues — same as the legacy swallowed errors.
 */
import * as fs from 'fs'
import { execFileSync } from 'child_process'

export interface ProcessIdentity {
  /** Process start time, source-tagged: `proc:<starttime ticks>` or `ps:<lstart>`. Unchanged by exec. */
  start: string
}

interface LiveProcess {
  identity: ProcessIdentity
  /** Process group id, when readable. */
  pgid: number | null
  cmdline: string
}

function fromProc(pid: number): LiveProcess | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8')
    // "pid (comm) state ppid pgrp …": comm may contain spaces/parens → split after the LAST ')'.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const pgid = Number(fields[2]) // field 5
    const starttime = fields[19] // field 22
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8')
    if (!starttime) return null
    return {
      identity: { start: `proc:${starttime}` },
      pgid: Number.isInteger(pgid) ? pgid : null,
      cmdline,
    }
  } catch {
    return null
  }
}

function fromPs(pid: number): LiveProcess | null {
  try {
    const opts = { encoding: 'utf-8' as const, stdio: ['ignore', 'pipe', 'ignore'] as any }
    const head = String(execFileSync('ps', ['-ww', '-o', 'pgid=,lstart=', '-p', String(pid)], opts)).trim()
    const cmdline = String(execFileSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], opts)).replace(/\n$/, '')
    const m = head.match(/^(\d+)\s+(.+)$/)
    if (!m) return null
    return {
      identity: { start: `ps:${m[2].trim()}` },
      pgid: Number(m[1]),
      cmdline,
    }
  } catch {
    return null
  }
}

/** Test seam: read via `ps` even where /proc exists (keeps the macOS/BSD path exercised). */
export const __inspectWithPs = fromPs

/** Read a live process (null when it does not exist or cannot be read). */
export function inspectProcess(pid: number): LiveProcess | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  return fs.existsSync('/proc/self/stat') ? fromProc(pid) : fromPs(pid)
}

/** Identity to record right after spawning a process (undefined when unreadable). */
export function captureIdentity(pid: number): ProcessIdentity | undefined {
  return inspectProcess(pid)?.identity
}

export type KillOutcome =
  | 'not-recorded' // no pid in the record
  | 'gone' // the process has already exited
  | 'denied' // exists but not ours (EPERM) — never touched
  | 'unverifiable' // identity cannot be read/checked — not touched
  | 'mismatch' // pid reused by a different process — not touched
  | 'killed' // SIGTERM sent (to its process group when it leads one)

export interface RecordedProcess {
  pid?: number
  /** Start time captured at spawn. Old records (earlier versions) have none → marker check only. */
  identity?: ProcessIdentity
  /**
   * Required: the live command line must contain it (every streamer script embeds
   * `TMUX_SESSION = '<session>';`). No marker → nothing is killed.
   */
  marker?: string
}

function errCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException)?.code
}

export function killRecordedProcess(rec: RecordedProcess): KillOutcome {
  const pid = rec.pid
  if (!pid || !Number.isInteger(pid) || pid <= 0) return 'not-recorded'
  try {
    process.kill(pid, 0)
  } catch (e) {
    if (errCode(e) === 'ESRCH') return 'gone'
    if (errCode(e) === 'EPERM') return 'denied'
    return 'unverifiable'
  }
  const live = inspectProcess(pid)
  if (!live) return 'unverifiable'
  if (!rec.marker) return 'unverifiable'
  if (rec.identity && live.identity.start !== rec.identity.start) return 'mismatch' // pid reused
  if (!live.cmdline.includes(rec.marker)) return 'mismatch' // not this session's streamer
  // A detached spawn leads its own process group → signal the group (the streamer and anything
  // it started); otherwise just the pid.
  const target = live.pgid === pid ? -pid : pid
  try {
    process.kill(target, 'SIGTERM')
    return 'killed'
  } catch (e) {
    if (errCode(e) === 'ESRCH') return 'gone'
    if (errCode(e) === 'EPERM') return 'denied'
    return 'unverifiable'
  }
}

/** The marker every loggable log streamer script embeds for its session. */
export function streamerMarker(tmuxSession: string): string {
  return `TMUX_SESSION = '${tmuxSession}';`
}
