/**
 * win32 command resolution (B3) — turn a LOGICAL CLI name (e.g. `claude`) into something ConPTY
 * can actually spawn. Windows globally-installed CLIs are usually `.cmd`/`.ps1` shims, and
 * node-pty/CreateProcess cannot spawn a bare name or a `.cmd` directly (no PATHEXT auto-resolve).
 * REPORT-r4 §4 (measured): absolute `.cmd` must run via `cmd.exe /c <abs.cmd>`; `.exe` runs direct.
 *
 * win32-only: called solely from LoggableSession.launchTmuxSession's win32 branch. Never runs on
 * Linux (that path stays tmux).
 *
 * C1 exception fix (capability matrix):
 *   - PATHEXT-INDEPENDENT. The lookup no longer shells to `where.exe` (which honours PATHEXT, so a
 *     PATHEXT without `.CMD` hid `claude.cmd` and left only the extensionless git-bash/npm POSIX
 *     shim, which CreateProcess cannot run). PATH is scanned in-process with a FIXED extension
 *     order instead.
 *   - Per PATH directory (PATH order wins across directories), a runnable Windows executable is
 *     preferred: `.exe` > `.cmd` > `.bat`. Only when no directory has one does a `.ps1` win; the
 *     extensionless POSIX shim is the last resort.
 *   - `.ps1` runs via `powershell.exe -NoProfile -ExecutionPolicy Bypass -File <ps1>` — NOT
 *     wrapped in `cmd /c` (cmd cannot execute a .ps1; it would open it with the file association).
 */

import * as fs from 'fs'
import * as path from 'path'

export interface ResolvedCommand {
  command: string
  prefixArgs?: string[]
}

/** Injectable environment (tests run on Linux; production uses process.env + the real fs). */
export interface ResolveWin32Deps {
  env?: { PATH?: string; Path?: string; ComSpec?: string }
  isFile?: (p: string) => boolean
}

/** Native/batch executables, in preference order within one directory. */
const RUNNABLE_EXTS = ['.exe', '.cmd', '.bat']
const PS1 = '.ps1'

function defaultIsFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/** Wrap an absolute path by extension: batch shims via cmd.exe /c, .ps1 via powershell, .exe direct. */
function wrapByExt(abs: string, comSpec?: string): ResolvedCommand {
  if (/\.(cmd|bat)$/i.test(abs)) {
    return { command: comSpec || 'cmd.exe', prefixArgs: ['/c', abs] }
  }
  if (/\.ps1$/i.test(abs)) {
    return {
      command: 'powershell.exe',
      prefixArgs: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', abs],
    }
  }
  return { command: abs }
}

export function resolveWin32Command(logical: string, deps: ResolveWin32Deps = {}): ResolvedCommand {
  const env = deps.env ?? process.env
  const isFile = deps.isFile ?? defaultIsFile
  const comSpec = env.ComSpec

  // Already a path with a known executable extension → wrap by ext (no lookup).
  if (/[\\/]/.test(logical) && /\.(exe|cmd|bat|ps1)$/i.test(logical)) {
    return wrapByExt(logical, comSpec)
  }

  // Candidate bases: a path-like name is probed as-is; a bare name in every PATH directory.
  const bases = /[\\/]/.test(logical)
    ? [logical]
    : (env.PATH ?? env.Path ?? '')
        .split(path.win32.delimiter)
        .filter(Boolean)
        .map((dir) => path.win32.join(dir, logical))

  let ps1: string | undefined
  let bare: string | undefined
  for (const base of bases) {
    for (const ext of RUNNABLE_EXTS) {
      if (isFile(base + ext)) return wrapByExt(base + ext, comSpec)
    }
    if (ps1 === undefined && isFile(base + PS1)) ps1 = base + PS1
    if (bare === undefined && isFile(base)) bare = base
  }
  if (ps1) return wrapByExt(ps1, comSpec)
  // Extensionless match (usually a POSIX shim) — last resort, spawned as-is. Not found at all →
  // the logical name; spawn then fails with a clear error.
  return { command: bare ?? logical }
}
