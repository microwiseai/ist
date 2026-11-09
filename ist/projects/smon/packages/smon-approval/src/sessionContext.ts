/**
 * sessionContext — resolve a monitored Claude session's own workspace and
 * scratchpad (owner decision B, 2026-10-09). I/O lives here; the gate
 * (sessionPaths.ts / deterministicGate.ts) stays pure and only consumes the
 * result.
 *
 * Chain (every step must succeed, else undefined → the scratchpad exception is
 * OFF and the gate behaves exactly as before):
 *   1. tmux session `ist--<name>` (isesh naming) or `<name>` → pane_pid
 *   2. ~/.claude/sessions/<pid>.json (written by Claude Code itself) →
 *      { sessionId, cwd, procStart }; procStart must equal /proc/<pid>/stat
 *      field 22 (a stale record of a reused pid is rejected)
 *   3. if the process cmdline carries `--session-id X`, X must equal sessionId
 *   4. scratchpad = /tmp/claude-<uid>/<slug(cwd)>/<sessionId>/scratchpad where
 *      slug replaces every non-alphanumeric char with '-'; the session dir
 *      /tmp/claude-<uid>/<slug>/<sessionId> must exist and be owned by us
 * Values from command text are never used.
 */

import { execFileSync } from 'child_process'
import { readFileSync, realpathSync, statSync } from 'fs'
import { homedir } from 'os'
import { join, posix } from 'path'
import type { SessionContext } from './sessionPaths.js'

export interface SessionContextDeps {
  home?: string
  uid?: number
  tmpRoot?: string
  /** tmux session name → pane pid (tests inject). */
  panePid?: (tmuxSession: string) => number | null
  readFile?: (p: string) => string
  isDir?: (p: string) => { owner: number } | null
  realpath?: (p: string) => string | null
}

/** Claude Code's project slug for a cwd. */
export function projectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-')
}

function defaultPanePid(tmuxSession: string): number | null {
  try {
    const out = execFileSync('tmux', ['list-panes', '-t', `=${tmuxSession}`, '-F', '#{pane_pid}'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] })
    const pids = out.trim().split('\n').filter(Boolean)
    if (pids.length !== 1) return null // ambiguous (several panes) → off
    const pid = Number(pids[0])
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

/**
 * Physical path of `p`: symlinks resolved; when `p` does not exist, its nearest
 * existing ancestor is resolved and the missing tail re-appended.
 */
export function nearestRealpath(p: string, real: (q: string) => string = realpathSync): string | null {
  let cur = posix.normalize(p)
  const tail: string[] = []
  for (let guard = 0; guard < 256; guard++) {
    try {
      const r = real(cur)
      return tail.length ? posix.join(r, ...tail.reverse()) : r
    } catch {
      if (cur === '/' || cur === '.') return null
      tail.push(posix.basename(cur))
      cur = posix.dirname(cur)
    }
  }
  return null
}

/** Resolve without caching. undefined on any doubt. */
export function resolveSessionContext(sessionName: string, deps: SessionContextDeps = {}): SessionContext | undefined {
  const home = deps.home ?? homedir()
  const uid = deps.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1)
  if (uid < 0) return undefined
  const tmpRoot = deps.tmpRoot ?? '/tmp'
  const readFile = deps.readFile ?? ((p: string) => readFileSync(p, 'utf8'))
  const isDir = deps.isDir ?? ((p: string) => {
    try { const s = statSync(p); return s.isDirectory() ? { owner: s.uid } : null } catch { return null }
  })
  const panePid = deps.panePid ?? defaultPanePid
  const realpath = deps.realpath ?? ((p: string) => nearestRealpath(p))

  const pid = panePid(`ist--${sessionName}`) ?? panePid(sessionName)
  if (!pid) return undefined
  let rec: { pid?: number; sessionId?: string; cwd?: string; procStart?: string }
  try { rec = JSON.parse(readFile(join(home, '.claude', 'sessions', `${pid}.json`))) } catch { return undefined }
  if (rec.pid !== pid || typeof rec.sessionId !== 'string' || typeof rec.cwd !== 'string') return undefined
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(rec.sessionId)) return undefined
  if (!rec.cwd.startsWith('/')) return undefined
  // stale record (pid reused) → off
  try {
    const stat = readFile(`/proc/${pid}/stat`)
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    if (rec.procStart === undefined || fields[19] !== String(rec.procStart)) return undefined // field 22 overall
  } catch { return undefined }
  try {
    const argv = readFile(`/proc/${pid}/cmdline`).split('\0')
    const k = argv.indexOf('--session-id')
    if (k >= 0 && argv[k + 1] !== rec.sessionId) return undefined
  } catch { /* cmdline unreadable: the session record alone decides */ }

  const sessionDir = posix.join(tmpRoot, `claude-${uid}`, projectSlug(rec.cwd), rec.sessionId)
  const d = isDir(sessionDir)
  if (!d || d.owner !== uid) return undefined
  return { workspace: posix.normalize(rec.cwd), scratchpad: posix.join(sessionDir, 'scratchpad'), realpath }
}

/**
 * Cached resolver for the Approver hot path (per session, `ttlMs`, failures
 * cached too so a broken session does not fork tmux on every poll).
 */
export function createSessionContextResolver(
  deps: SessionContextDeps = {},
  ttlMs = 60_000,
  now: () => number = Date.now,
): (sessionName: string) => SessionContext | undefined {
  const cache = new Map<string, { at: number; v: SessionContext | undefined }>()
  return (name) => {
    const c = cache.get(name)
    if (c && now() - c.at < ttlMs) return c.v
    let v: SessionContext | undefined
    try { v = resolveSessionContext(name, deps) } catch { v = undefined }
    cache.set(name, { at: now(), v })
    return v
  }
}
