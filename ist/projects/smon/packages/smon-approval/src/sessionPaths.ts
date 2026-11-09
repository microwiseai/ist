/**
 * sessionPaths — where a monitored session may write without a human.
 *
 * Owner decision B (2026-10-09): a session may write / rm inside ITS OWN
 * scratchpad (`/tmp/claude-<uid>/<project-slug>/<session-id>/scratchpad`); the
 * rest of /tmp is NOT a free zone. How the scratchpad of a session is known is
 * decided OUTSIDE this module (sessionContext.ts: tmux pane → claude process
 * `--session-id` + isesh workspace); here it is just a trusted input.
 *
 * Pure; no I/O. `home` injectable.
 */

import { posix } from 'path'
import { homedir } from 'os'
import { sensitivePathReason } from '@ist/sbot'
import { isProtectedConfigPath } from './rulesGuard.js'

export interface SessionContext {
  /** The session's repo checkout (isesh workspace). */
  workspace?: string
  /**
   * The session's own scratchpad dir (absolute), computed by smon from the
   * session record — never taken from command text.
   */
  scratchpad?: string
  /**
   * Physical path resolver (symlinks resolved; a missing path resolved via its
   * nearest existing ancestor). Required for the scratchpad exception: without
   * it the exception is OFF (a `$SP/link -> ~` would otherwise escape).
   */
  realpath?: (p: string) => string | null
}

/** `p` equals `dir` or is below it (both absolute, normalized). */
export function isInside(p: string, dir: string | undefined): boolean {
  if (!dir) return false
  const d = posix.normalize(dir).replace(/\/+$/, '')
  const q = posix.normalize(p)
  return q === d || q.startsWith(d + '/')
}

/**
 * Literal `NAME=value` assignments in the text (values without `$(`, backticks
 * or unresolved variables). A name assigned twice with different values, or
 * assigned something we cannot evaluate, maps to null (unknown).
 */
export function literalAssignments(text: string, home: string = homedir()): Map<string, string | null> {
  const vars = new Map<string, string | null>()
  const re = /(?:^|[\s;&|(])(?:(?:export|declare|local|readonly)\s+(?:-\w+\s+)*)?([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|)'"]*)/g
  for (const m of text.matchAll(re)) {
    let v: string | null = m[2].replace(/^(['"])(.*)\1$/s, '$2')
    const raw = v
    v = expand(v, home, vars)
    if (v === null || /\$\(|`/.test(raw)) v = null
    const prev = vars.get(m[1])
    vars.set(m[1], prev !== undefined && prev !== v ? null : v)
  }
  for (const m of text.matchAll(/\b(?:for|read)\s+(?:-\w+\s+)*([A-Za-z_][A-Za-z0-9_]*)/g)) vars.set(m[1], null)
  return vars
}

/** Expand ~ / $HOME / $NAME from `vars`; null when anything stays unresolved. */
function expand(p: string, home: string, vars: Map<string, string | null>): string | null {
  let s = p
  if (s === '~' || s.startsWith('~/')) s = home + s.slice(1)
  let unknown = false
  s = s.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (_m, name: string) => {
    if (name === 'HOME') return home
    const v = vars.get(name)
    if (v === undefined || v === null) { unknown = true; return '' }
    return v
  })
  if (unknown || /[$`*?[{]/.test(s)) return null
  return s
}

/** Resolve a target word to an absolute normalized path, or null (unknown). */
export function resolveTarget(
  word: string,
  ctx: { home: string; vars: Map<string, string | null>; cwd: string | null },
): string | null {
  if (/^~[^/]/.test(word)) return null // ~user
  const e = expand(word, ctx.home, ctx.vars)
  if (e === null || e === '') return null
  if (e.startsWith('/')) return posix.normalize(e)
  if (!ctx.cwd) return null
  return posix.normalize(`${ctx.cwd}/${e}`)
}

const RC_FILES = new Set([
  '.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.profile', '.zshrc', '.zprofile', '.zshenv',
  '.zlogin', '.inputrc', '.gitconfig', '.npmrc', '.netrc', '.envrc', '.tmux.conf', '.vimrc', '.ssh',
])
// No CLI-specific config dirs here (owner 2026-10-09): a CLI's own permission
// configuration comes from its adapter (cliAdapter.ts, TierDOptions.cliAdapter).
const HOME_DIRS = ['.ist', '.config', '.ssh', '.gnupg', '.aws', '.local/bin', '.npm-global', '.nvm', '.cargo', '.docker', '.kube']

/**
 * Write targets that need a human even inside the repo / scratchpad: smon/sbot
 * config, ~/.ist, shell rc / dotfiles in $HOME, any `.git` / `.husky`
 * component (hooks, config), and sbot's credential paths. (CLI permission
 * configs: adapter-provided, see judgeWriteTargets `permissionConfig`.)
 */
export function protectedWriteTarget(abs: string, home: string = homedir()): string | null {
  if (isProtectedConfigPath(abs, { home })) return 'smon/sbot config'
  const parts = abs.split('/').filter(Boolean)
  if (parts.some((c) => c === '.git' || c === '.husky')) return 'git metadata/hooks'
  for (const d of HOME_DIRS) if (isInside(abs, posix.join(home, d))) return `~/${d}`
  if (posix.dirname(abs) === posix.normalize(home) && (RC_FILES.has(posix.basename(abs)) || posix.basename(abs).startsWith('.'))) return `~/${posix.basename(abs)}`
  const s = sensitivePathReason(abs, home)
  if (s) return s
  return null
}

/** Write targets every session may use without a human. */
const FREE_TARGETS = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/

/**
 * Judge a list of raw write-target words for a command whose text is `text`.
 * ok → every target resolves inside the session's scratchpad or workspace and
 * none is protected. Otherwise the first offending target with a reason.
 */
export function judgeWriteTargets(
  targets: string[],
  text: string,
  session: SessionContext | undefined,
  home: string = homedir(),
  permissionConfig?: (path: string) => string | null,
): { ok: true } | { ok: false; target: string; why: string } {
  if (!targets.length) return { ok: true }
  const vars = literalAssignments(text, home)
  const cwd = commandCwd(text, session, home, vars)
  for (const t of targets) {
    if (FREE_TARGETS.test(t)) continue
    const abs = resolveTarget(t, { home, vars, cwd })
    if (abs === null) return { ok: false, target: t, why: 'unresolved' }
    if (FREE_TARGETS.test(abs)) continue
    const p = protectedWriteTarget(abs, home)
    if (p) return { ok: false, target: t, why: `protected:${p}` }
    const pc = permissionConfig?.(abs)
    if (pc) return { ok: false, target: t, why: `protected:${pc}` }
    if (isInside(abs, session?.scratchpad)) continue
    if (isInside(abs, session?.workspace)) continue
    return { ok: false, target: t, why: 'outside-workspace-and-scratchpad' }
  }
  return { ok: true }
}

/**
 * Owner decision B: may these raw write targets be auto-approved as writes
 * into the session's OWN scratchpad? Fail-closed on everything it cannot prove:
 *   - feature off without session.scratchpad AND session.realpath;
 *   - variables: only a name whose literal value in this command is EXACTLY
 *     the computed scratchpad is substituted (`S=<that path>`); any other
 *     `$X`, `$(…)`, `~user` → reject; a `..` component anywhere → reject
 *     (bash resolves `link/..` physically, normalize() would not);
 *   - relative targets only after a `cd` into the scratchpad;
 *   - glob only in the last component, never a dot-glob; judged by its dir;
 *   - lexical AND physical (realpath) location strictly inside the scratchpad
 *     (`rootAllowed` lets mkdir/touch name the root itself; rm/mv never: the
 *     scratchpad root and `$SP/*` go to a human);
 *   - protected targets (protectedWriteTarget) → reject.
 */
export function judgeScratchpadTargets(
  targets: string[],
  text: string,
  session: SessionContext | undefined,
  opts: { home?: string; rootAllowed?: boolean } = {},
): { ok: true } | { ok: false; target: string; why: string } {
  const sp = session?.scratchpad
  const real = session?.realpath
  if (!sp || !real) return { ok: false, target: '', why: 'scratchpad-unknown' }
  if (!targets.length) return { ok: false, target: '', why: 'no-targets' }
  const home = opts.home ?? homedir()
  const spN = posix.normalize(sp).replace(/\/+$/, '')
  const spReal = real(spN)
  if (!spReal) return { ok: false, target: '', why: 'scratchpad-unresolved' }
  const vars = new Map<string, string | null>()
  for (const [k, v] of literalAssignments(text, home)) vars.set(k, v !== null && posix.normalize(v).replace(/\/+$/, '') === spN ? spN : null)
  const cwd = commandCwd(text, { scratchpad: spN }, home, vars)
  for (const raw of targets) {
    if (raw.split('/').includes('..')) return { ok: false, target: raw, why: 'dotdot' }
    const slash = raw.lastIndexOf('/')
    const base = raw.slice(slash + 1)
    let word = raw
    let globbed = false
    if (/[*?[{]/.test(raw.slice(0, slash + 1))) return { ok: false, target: raw, why: 'glob-above-last' }
    if (/[*?[{]/.test(base)) {
      if (base.startsWith('.') || slash < 0) return { ok: false, target: raw, why: 'dot-or-bare-glob' }
      word = raw.slice(0, slash)
      globbed = true
    }
    const abs = resolveTarget(word, { home, vars, cwd: cwd !== null && isInside(cwd, spN) ? cwd : null })
    if (abs === null) return { ok: false, target: raw, why: 'unresolved' }
    const rp = real(abs)
    if (rp === null) return { ok: false, target: raw, why: 'realpath-failed' }
    // globbed: the DIRECTORY must be strictly below the root (`$SP/*` = root contents)
    const rootOk = opts.rootAllowed && !globbed
    for (const [p, base0] of [[abs, spN], [rp, spReal]] as const) {
      if (!isInside(p, base0)) return { ok: false, target: raw, why: p === rp ? 'symlink-escape' : 'outside-scratchpad' }
      if (posix.normalize(p).replace(/\/+$/, '') === base0 && !rootOk) return { ok: false, target: raw, why: 'scratchpad-root' }
    }
    const prot = protectedWriteTarget(abs, home) ?? protectedWriteTarget(rp, home)
    if (prot) return { ok: false, target: raw, why: `protected:${prot}` }
  }
  return { ok: true }
}

/**
 * The cwd relative targets resolve against: the workspace when the command
 * never `cd`s; the single literal `cd` destination when every `cd` agrees;
 * otherwise unknown (null).
 */
function commandCwd(text: string, session: SessionContext | undefined, home: string, vars: Map<string, string | null>): string | null {
  const cds = [...text.matchAll(/(?:^|[;&|(\n])\s*cd(?=[\s;&|)]|$)(?:\s+(?:--\s+)?([^\s;&|)]+))?/g)]
  if (!cds.length) return session?.workspace ?? null
  let dir: string | null | undefined
  for (const m of cds) {
    const arg = m[1]?.replace(/^(['"])(.*)\1$/, '$2')
    const d = arg === undefined ? home : resolveTarget(arg, { home, vars, cwd: session?.workspace ?? null })
    if (d === null) return null
    if (dir !== undefined && dir !== d) return null
    dir = d
  }
  return dir ?? null
}

/** `tee` operands (files it writes), from raw text. */
export function teeTargets(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/(?:^|[|;&(\n]\s*|\s)tee((?:\s+[^\s|;&)<>]+)*)/g)) {
    for (const w of m[1].trim().split(/\s+/)) if (w && !w.startsWith('-')) out.push(w.replace(/^(['"])(.*)\1$/, '$2'))
  }
  return out
}
