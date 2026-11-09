/**
 * win32 executable resolution for LaunchSpec.argv (interface-v1 §1.1 R-LAUNCH).
 * Same rule as loggable-core 0.9.0 `resolveWin32Command` (rule D, win-dev 11/04) so 0.9 (legacy)
 * and 0.10 (v1) consumers launch the same program:
 *   - PATH is scanned DIRECTLY (no where.exe → PATHEXT does not matter; a PATHEXT without .CMD no
 *     longer hides `claude.cmd` behind the extensionless git-bash/npm POSIX shim).
 *   - PATH order wins across directories. Within ONE directory: .exe > .cmd > .bat. Only when no
 *     directory has one of those does a .ps1 win; an extensionless match is the last resort
 *     (spawned as-is). Not found → the logical name as-is (the spawn failure surfaces).
 *   - A name with an explicit known extension (`x.cmd`) is looked up as named.
 *   - argv[0] already absolute with a known extension → no lookup; an absolute .cmd/.bat with a
 *     same-name .exe in the same directory → that .exe (A5, D1 ② — same-folder .exe first).
 *   - Wrapping: .exe → direct; .cmd/.bat → [%ComSpec% || cmd.exe, '/c', abs, ...args];
 *     .ps1 → ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', abs, ...args]
 *     (never `cmd /c x.ps1`, which opens the file association instead of running it).
 *   - .cmd/.bat with a cmd metacharacter in any argument (& | < > ^ % ! " CR LF): REJECTED with
 *     InvalidOption naming the characters (D1, fail-closed — `cmd /c` does not follow MSVCRT quoting,
 *     BatBadBut / CVE-2024-27980 class). .exe/.ps1 never go through cmd, so they are never rejected.
 * Pure (PATH + file check injected) so it is tested on Linux.
 */
import { win32 } from 'path'
import { InvalidOptionError } from '../errors.js'

export interface ResolvedLaunch {
  command: string
  args: string[]
}

export interface Win32ResolveDeps {
  /** The PATH to scan (the env the program is spawned with). Preferred over `where`. */
  path?: string
  /** Regular-file check. Needed for the PATH scan and the same-directory .exe of an absolute .cmd/.bat. */
  exists?(path: string): Promise<boolean> | boolean
  /**
   * @deprecated 0.5.3 — compatibility only, used when `path`/`exists` are not given: the matches
   * (all `where.exe <name>` lines, in order) are treated as the PATH directories they sit in, then
   * the same rule applies.
   */
  where?(name: string): Promise<string[]>
  /** %ComSpec%. Default 'cmd.exe'. */
  comspec?: string
}

const ABS_RE = /^(?:[a-zA-Z]:[\\/]|\\\\)/
const KNOWN_EXT_RE = /\.(exe|cmd|bat|ps1)$/i
const CMD_EXT_RE = /\.(cmd|bat)$/i
const PS1_RE = /\.ps1$/i
/** Native/batch executables, in preference order within one directory. */
const RUNNABLE_EXTS = ['.exe', '.cmd', '.bat']
/** Characters cmd.exe interprets inside `cmd /c x.cmd args` regardless of MSVCRT quoting (D1). */
const CMD_META_RE = /[&|<>^%!"\r\n]/g
export const POWERSHELL_FILE_PREFIX = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] as const

function cmdMetaIn(args: readonly string[]): string[] {
  const found = new Set<string>()
  for (const a of args) for (const m of a.match(CMD_META_RE) ?? []) found.add(m)
  return [...found]
}

function showChar(c: string): string {
  return c === '\r' ? '\\r' : c === '\n' ? '\\n' : c
}

function wrap(abs: string, args: string[], comspec: string): ResolvedLaunch {
  if (PS1_RE.test(abs)) return { command: 'powershell.exe', args: [...POWERSHELL_FILE_PREFIX, abs, ...args] }
  if (CMD_EXT_RE.test(abs)) {
    const bad = cmdMetaIn(args)
    if (bad.length) {
      throw new InvalidOptionError('conpty', 'createSession', ['argv'], `${abs} runs through cmd.exe and an argument contains cmd metacharacter(s) ${bad.map((c) => `'${showChar(c)}'`).join(' ')} — rejected (D1; no same-name .exe found). Pass such data via a file/env instead of argv`)
    }
    return { command: comspec, args: ['/c', abs, ...args] }
  }
  return { command: abs, args }
}

/** A .cmd/.bat with a same-name .exe next to it → the .exe (A5); otherwise `abs` wrapped. */
async function fromFile(abs: string, args: string[], comspec: string, exists?: Win32ResolveDeps['exists']): Promise<ResolvedLaunch> {
  if (CMD_EXT_RE.test(abs) && exists) {
    const exe = abs.replace(CMD_EXT_RE, '.exe')
    if (await exists(exe)) return { command: exe, args }
  }
  return wrap(abs, args, comspec)
}

/** PATH entries in order (empty entries dropped, surrounding quotes stripped). */
function pathDirs(path: string): string[] {
  return path
    .split(win32.delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
}

/** Rule D over candidate bases (one per PATH directory, in order). */
async function scan(logical: string, bases: string[], args: string[], comspec: string, exists: (p: string) => Promise<boolean> | boolean): Promise<ResolvedLaunch> {
  if (KNOWN_EXT_RE.test(logical)) {
    for (const base of bases) if (await exists(base)) return fromFile(base, args, comspec, exists)
    return { command: logical, args }
  }
  let ps1: string | undefined
  let bare: string | undefined
  for (const base of bases) {
    for (const ext of RUNNABLE_EXTS) if (await exists(base + ext)) return wrap(base + ext, args, comspec)
    if (ps1 === undefined && (await exists(base + '.ps1'))) ps1 = base + '.ps1'
    if (bare === undefined && (await exists(base))) bare = base
  }
  if (ps1) return wrap(ps1, args, comspec)
  return { command: bare ?? logical, args }
}

export async function resolveWin32Argv(argv: readonly string[], deps: Win32ResolveDeps): Promise<ResolvedLaunch> {
  const [logical, ...args] = argv
  const comspec = deps.comspec || 'cmd.exe'
  if (ABS_RE.test(logical) && KNOWN_EXT_RE.test(logical)) return fromFile(logical, args, comspec, deps.exists)
  const pathLike = /[\\/]/.test(logical)

  if (deps.path !== undefined && deps.exists) {
    const bases = pathLike ? [logical] : pathDirs(deps.path).map((d) => win32.join(d, logical))
    return scan(logical, bases, args, comspec, deps.exists)
  }
  if (deps.where) {
    // Compatibility: the where.exe matches stand in for the file system — their directories, in
    // first-seen order, are the PATH; a file "exists" iff where listed it.
    const matches = (await deps.where(logical)).map((s) => s.trim()).filter(Boolean)
    if (matches.length === 0) return { command: logical, args }
    const listed = new Set(matches.map((m) => m.toLowerCase()))
    const has = (p: string) => listed.has(p.toLowerCase())
    const dirs: string[] = []
    for (const m of matches) {
      const d = win32.dirname(m)
      if (!dirs.some((x) => x.toLowerCase() === d.toLowerCase())) dirs.push(d)
    }
    const name = win32.basename(logical)
    return scan(logical, dirs.map((d) => win32.join(d, name)), args, comspec, has)
  }
  return { command: logical, args }
}

/** The PATH value of a spawn env (Windows keys are case-insensitive; the last-set spelling wins). */
export function envPath(env: Record<string, string | undefined>): string {
  let v: string | undefined
  for (const [k, val] of Object.entries(env)) if (k.toLowerCase() === 'path' && typeof val === 'string') v = val
  return v ?? ''
}

/**
 * Real `where.exe` lookup (win32 only). Not found / where failure → [].
 * @deprecated 0.5.3 — createSession scans PATH directly (rule D); kept for API compatibility.
 */
export async function whereExe(name: string, timeoutMs: number, env?: Record<string, string>): Promise<string[]> {
  const { execFile } = await import('child_process')
  return await new Promise<string[]>((resolve) => {
    execFile('where.exe', [name], { timeout: timeoutMs, windowsHide: true, ...(env ? { env } : {}) }, (err, stdout) => {
      if (err) return resolve([])
      resolve(String(stdout).split(/\r?\n/).map((s) => s.trim()).filter(Boolean))
    })
  })
}

/** Real regular-file check (win32 only). */
export async function fileExists(path: string): Promise<boolean> {
  const { stat } = await import('fs/promises')
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}
