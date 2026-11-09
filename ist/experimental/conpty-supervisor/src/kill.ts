/**
 * KillStrategy — the process-tree termination seam.
 *
 * This is one of only two genuinely OS-specific pieces (the other is loading the ConPTY
 * prebuilt). Injected so the Supervisor core stays OS-agnostic and testable on Linux.
 *
 *   win32 : pty.kill() + `taskkill /PID <pid> /T /F`   (spike-verified: kills grandchildren,
 *           and does NOT rely on node-pty's conpty_console_list, which crashes headless).
 *   posix : pty.kill('SIGKILL') + best-effort process-group kill.
 *
 * The spike (REPORT-conpty-spike-m2-findings.md §4/§5) proved taskkill /T /F terminates the
 * whole tree while node-pty's internal console-list path throws `AttachConsole failed`
 * headless — so the daemon OWNS kill rather than delegating to node-pty.
 */

import { execFile } from 'node:child_process'
import type { IPty } from './pty-types.js'

/** May return a promise that settles when the kill finished (awaited by Supervisor.settled()). */
export type KillStrategy = (pty: IPty) => void | Promise<void>

export const windowsKill: KillStrategy = (pty) => {
  const pid = pty.pid
  // Ask node-pty to release its handles first (best-effort; may emit a non-fatal
  // AttachConsole error from its console-list agent in headless contexts — ignored).
  try {
    pty.kill()
  } catch {
    /* ignore */
  }
  // Authoritative process-tree kill (grandchildren included). Settles when taskkill is done so a
  // host exiting right after a kill does not take taskkill down with it (libuv job object).
  return new Promise<void>((resolve) => {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => resolve())
  })
}

export const posixKill: KillStrategy = (pty) => {
  try {
    pty.kill('SIGKILL')
  } catch {
    /* ignore */
  }
  // Best-effort process-group kill (node-pty children on posix share the pty session).
  try {
    process.kill(-pty.pid, 'SIGKILL')
  } catch {
    /* ignore: no pgid or already gone */
  }
}

export function defaultKillStrategy(platform: NodeJS.Platform = process.platform): KillStrategy {
  return platform === 'win32' ? windowsKill : posixKill
}
