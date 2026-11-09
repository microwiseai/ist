/**
 * Parent-process caller guess for the event log (callerSrc 'parent').
 *
 * Callers often run the CLI through a shell (e.g. smon-approval uses
 * execSync('imessenger approve …') → parent is `/bin/sh -c …`). So: try the
 * parent's cmdline; while the process is a shell (comm sh/bash/dash/zsh), go up
 * one more level. At most MAX_LEVELS processes are examined.
 *
 * /proc access is injected (ProcReader) so this is testable.
 */

import { readFileSync } from 'fs'

export const MAX_LEVELS = 3
export const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh'])

export interface ProcReader {
  /** /proc/<pid>/comm, or null */
  comm(pid: number): string | null
  /** /proc/<pid>/cmdline split on NUL, or null */
  cmdline(pid: number): string[] | null
  /** Parent pid of <pid> (/proc/<pid>/stat field 4), or null */
  ppidOf(pid: number): number | null
}

/**
 * @param ppid  this process's parent pid
 * @param guess eventLog.guessIstCaller ('<pkg>@<ver>' from argv, or null)
 */
export function guessCallerFromAncestors(
  ppid: number,
  proc: ProcReader,
  guess: (args: string[]) => string | null
): string | null {
  let pid: number | null = ppid
  for (let level = 0; level < MAX_LEVELS && pid != null && pid > 0; level++) {
    try {
      const args = proc.cmdline(pid)
      const hit = args ? guess(args) : null
      if (hit) return hit
      const comm = proc.comm(pid)
      if (!comm || !SHELLS.has(comm)) return null
      pid = proc.ppidOf(pid)
    } catch {
      return null
    }
  }
  return null
}

const read = (p: string): string | null => {
  try {
    return readFileSync(p, 'utf-8')
  } catch {
    return null
  }
}

/** Real /proc reader (Linux). Every failure → null. */
export const linuxProc: ProcReader = {
  comm: (pid) => read(`/proc/${pid}/comm`)?.trim() || null,
  cmdline: (pid) => {
    const s = read(`/proc/${pid}/cmdline`)
    return s == null ? null : s.split('\0').filter(Boolean)
  },
  ppidOf: (pid) => {
    const s = read(`/proc/${pid}/stat`)
    if (!s) return null
    // "<pid> (<comm>) <state> <ppid> …" — comm may contain spaces/parens
    const m = /\)\s+\S+\s+(\d+)/.exec(s.slice(s.lastIndexOf(')')))
    return m ? Number(m[1]) : null
  },
}
