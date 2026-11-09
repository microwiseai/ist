/**
 * In-process executable lookup for the CLI preflight (tmux-dip — replaces `which`/`where` exec).
 *
 * Platform-agnostic: no process.platform branch and no child process. The search follows the
 * environment the process actually has:
 *   - a name containing a path separator is checked as-is (like `which ./x` / `which /abs/x`);
 *   - otherwise each PATH entry is searched in order (path.delimiter; an EMPTY entry means the
 *     current directory, as POSIX `which` does);
 *   - extensions: when PATHEXT is defined (Windows), name + each PATHEXT extension is also tried
 *     (where.exe semantics), plus the bare name; without PATHEXT only the bare name;
 *   - a match must be a regular file the process may execute (X_OK; on Windows X_OK = exists).
 *
 * Intended difference vs where.exe (approved, CHANGELOG): the current directory is NOT searched
 * first — only PATH. `which` on Linux never searched cwd (unless PATH has an empty/`.` entry).
 */
import * as fs from 'fs'
import * as path from 'path'

export interface FindExecutableEnv {
  PATH?: string
  Path?: string
  PATHEXT?: string
}

function isExecutableFile(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false
    fs.accessSync(p, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Absolute (or as-given, for path-like names) path of the first match, or null. */
export function findExecutable(name: string, env: FindExecutableEnv = process.env): string | null {
  if (!name) return null
  const exts = env.PATHEXT ? ['', ...env.PATHEXT.split(';').filter(Boolean)] : ['']
  const candidatesFor = (base: string) => exts.map((e) => base + e)

  if (name.includes('/') || name.includes(path.sep)) {
    return candidatesFor(name).find(isExecutableFile) ?? null
  }
  const pathVar = env.PATH ?? env.Path ?? ''
  for (const dir of pathVar.split(path.delimiter)) {
    const base = path.join(dir === '' ? '.' : dir, name)
    const hit = candidatesFor(base).find(isExecutableFile)
    if (hit) return hit
  }
  return null
}
