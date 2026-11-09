/**
 * rulesGuard — built-in Tier D DENY that stops a monitored (worker) session from
 * changing the approval rules / config that govern it.
 *
 * Denied (per bash segment, see segmentCommand.ts):
 *   - `smon allow <write-subcommand>` (anything other than list / help)
 *   - writes / edits / deletes of files under ~/.ist/smon/ or ~/.ist/sbot/:
 *       redirects (`>`, `>>`, `&>`, `2>`, `>|`, `<>`), `tee`, `sed -i` / `perl -i`,
 *       `cp` / `install` / `rsync` / `ln` destination, `mv` / `rm` / `truncate` /
 *       `touch` / `chmod` / … any operand, `dd of=`, `find … -delete|-exec`,
 *       and — fail-closed — any other non-read-only command (interpreters such as
 *       `node -e` / `python3 -c`, editors, …) that mentions those directories.
 *   - Write / Edit tool requests whose file_path (target) is under those dirs.
 * Unparseable bash (`$( )`, heredoc, …) falls back to a coarse text scan.
 *
 * Verdict kinds (2026-10-09, rulesGuardVerdict): 'deny' = established write →
 * DENY; 'review' = may write (interpreter / unknown program naming the path,
 * unresolved `$VAR` destination, unknown program in a protected cwd,
 * unparseable mention without a write statement) → human-only NO_MATCH.
 * Reads (`cd ~/.ist/smon/logs; ls | grep | cut | head`, `… || true`) → null.
 *
 * Pure (no I/O); `home` is injectable for tests.
 */

import { posix } from 'path'
import { homedir } from 'os'
import type { PermissionRequest } from '@ist/sbot'
import { segmentCommand, stripWrappers, type Segment } from './segmentCommand.js'

export interface RulesGuardOptions {
  home?: string
  /**
   * Physical path resolver (symlinks resolved). When given, an absolute path
   * whose realpath lands in the real ~/.ist/{smon,sbot} is protected too
   * (`$SP/link -> ~/.ist/smon`).
   */
  realpath?: (p: string) => string | null
  /**
   * The session's CLI permission-config checker (cliAdapter.ts
   * permissionConfigChecker): `(path, cwd?) → label | null`. A WRITE to such a
   * path is DENY (rules-guard level — no passbook entry can pass it); reads are
   * not guarded. Absent → no CLI config is protected by the guard.
   */
  permissionConfig?: (path: string, cwd?: string) => string | null
}

const PROTECTED_DIRS = ['smon', 'sbot']

// ─── path helpers ────────────────────────────────────────────

function globToRegExp(g: string): RegExp {
  let re = ''
  for (let i = 0; i < g.length; i++) {
    const c = g[i]
    if (c === '*') re += '.*'
    else if (c === '?') re += '.'
    else if (c === '[') {
      const close = g.indexOf(']', i + 1)
      if (close < 0) { re += '\\['; continue }
      let body = g.slice(i + 1, close)
      if (body.startsWith('!')) body = '^' + body.slice(1)
      re += `[${body.replace(/\\/g, '\\\\')}]`
      i = close
    } else re += c.replace(/[.+^${}()|\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

/**
 * Does a (possibly glob / brace) path component match `literal`?
 * Brace expansion only happens in bash for `{a,b}` / `{x..y}`; a brace pair
 * without `,` / `..` (`{id}`, `{user}`) is a literal word (2026-10-09 FP:
 * `GET /articles/{user}/{slug}` matched `.ist/smon`). `${NAME}` never reaches
 * here as a brace (expandVars / hasUnresolvedVar handle it).
 */
function componentMatches(comp: string, literal: string): boolean {
  if (comp === literal) return true
  const brace = /\{([^{}]*)\}/.exec(comp)
  if (brace && (brace[1].includes(',') || brace[1].includes('..'))) {
    if (brace[1].includes('..')) return true // sequence expansion: be conservative
    const pre = comp.slice(0, brace.index)
    const post = comp.slice(brace.index + brace[0].length)
    return brace[1].split(',').some((alt) => componentMatches(pre + alt + post, literal))
  }
  if (/[*?[]/.test(comp)) {
    try { return globToRegExp(comp).test(literal) } catch { return true }
  }
  return false
}

/** `$NAME` / `${NAME}` / `${…}` left after expandVars → value unknown. */
function hasUnresolvedVar(p: string): boolean {
  return /\$(?:\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?!$-])/.test(p)
}

function expandVars(p: string, home: string, vars?: Map<string, string>): string {
  let s = p
  if (s === '~' || s.startsWith('~/')) s = home + s.slice(1)
  return s.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m0, name: string) => {
    if (name === 'HOME') return home
    return vars?.get(name) ?? m0
  })
}

/** `.ist` then smon|sbot (or nothing, when `bareOk`) starting at parts[i]. */
function istAt(parts: string[], i: number, bareOk: boolean): boolean {
  if (!componentMatches(parts[i] ?? '', '.ist')) return false
  const next = parts[i + 1]
  if (next === undefined) return bareOk
  return PROTECTED_DIRS.some((d) => componentMatches(next, d))
}

/** Absolute normalized path inside the REAL ~/.ist/{smon,sbot} (or = ~/.ist). */
function underRealHomeIst(abs: string, home: string): boolean {
  const parts = abs.split('/').filter((x) => x !== '')
  const h = posix.normalize(home).split('/').filter((x) => x !== '')
  if (parts.length < h.length + 1) return false
  for (let i = 0; i < h.length; i++) if (!componentMatches(parts[i], h[i])) return false
  return istAt(parts, h.length, true)
}

/**
 * Is `raw` a path to (or into) the REAL ~/.ist/smon, ~/.ist/sbot or ~/.ist itself?
 *
 * Only the actual home location counts — never a `.ist/smon` substring
 * elsewhere (FP 2026-10-09: `cp … $SP/mighome/.ist/sbot/` in a scratchpad fake
 * home). Relative paths resolve against `cwd` when known; with no cwd, a
 * relative path counts only when it could still be the real one (`.ist/smon`,
 * `../.ist/smon` — the cwd may be $HOME or below it). An unresolved `$VAR`
 * prefix (`$X/.ist/smon`, X may be $HOME) counts. With `realpath`, a path that
 * physically lands in the real dirs (symlink) counts too.
 */
export function isProtectedConfigPath(
  raw: string,
  opts: { home?: string; cwd?: string; vars?: Map<string, string>; realpath?: (p: string) => string | null } = {},
): boolean {
  const home = opts.home ?? homedir()
  let p = expandVars(raw.trim(), home, opts.vars)
  if (!p) return false
  if (!p.startsWith('/') && opts.cwd) p = `${expandVars(opts.cwd, home, opts.vars)}/${p}`
  p = posix.normalize(p)
  const parts = p.split('/').filter((x) => x !== '')
  if (!p.startsWith('/')) {
    // unresolved variable / home-relative glob prefix: could be $HOME
    if (/^[$~]/.test(parts[0] ?? '')) return parts.some((_, i) => i > 0 && istAt(parts, i, false))
    let i = 0
    while (parts[i] === '..') i++
    return istAt(parts, i, false)
  }
  if (underRealHomeIst(p, home)) return true
  if (opts.realpath && !hasUnresolvedVar(p) && !/[*?[{]/.test(p)) {
    const rp = opts.realpath(p)
    if (rp && rp !== p && underRealHomeIst(posix.normalize(rp), home)) return true
  }
  return false
}

/**
 * Loose textual mention of the real ~/.ist/smon|sbot (interpreter code,
 * unparseable text): `.ist … smon|sbot` within 40 chars, EXCEPT occurrences
 * attached to a concrete non-home directory (`/tmp/x/mighome/.ist/sbot`,
 * `fake/.ist/smon`). `~/`, `$HOME/`, the literal home, an unresolved `$VAR/`,
 * a glob or `..` prefix, or a bare `.ist` (e.g. `join(home, '.ist', 'smon')`) count.
 */
export function mentionsProtected(text: string, home: string = homedir()): boolean {
  for (const m of text.matchAll(/\.ist\b[\s\S]{0,40}?\b(?:smon|sbot)\b/g)) {
    const before = text.slice(0, m.index)
    const tok = /[^\s'"`=:(,|;<>&@#]*$/.exec(before)?.[0] ?? ''
    if (!tok) return true
    if (!tok.endsWith('/')) return true // `x.ist/…`: odd shape → conservative
    const dir = expandVars(tok.slice(0, -1), home)
    if (!dir) return true // `/.ist/smon` from root
    if (hasUnresolvedVar(dir) || /[*?[{]/.test(dir) || /^~/.test(dir)) return true
    if (dir.split('/').includes('..')) return true
    if (dir.startsWith('/')) {
      if (posix.normalize(dir) === posix.normalize(home)) return true
      continue // a concrete other directory
    }
    continue // relative `fake/.ist/smon`
  }
  return false
}

/**
 * Three-valued protectedness: 'yes' (resolves into a protected dir), 'maybe'
 * (an unresolved `$VAR` could point there — a WRITE to it needs a human), 'no'.
 */
export function protectedness(
  raw: string,
  opts: { home?: string; cwd?: string; vars?: Map<string, string>; text?: string } = {},
): 'yes' | 'maybe' | 'no' {
  if (isProtectedConfigPath(raw, opts)) return 'yes'
  const home = opts.home ?? homedir()
  const p = expandVars(raw.trim(), home, opts.vars)
  // Not a path at all (awk / sed program text the lexer kept `>` in).
  if (/[\s"'{}=&|;<>]/.test(p.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, ''))) return 'no'
  if (!hasUnresolvedVar(p)) return 'no'
  // An unresolved `$NAME` that THIS command assigns in a form the segmenter
  // does not track (`export N=…`, `declare`, `local`, `for N in …`, a junk
  // prefix before `N=…`): try every assigned value; unknowable → maybe.
  // A name the command never assigns comes from the environment (Claude Code
  // does not persist shell variables between commands) → literal, as before.
  const text = opts.text ?? ''
  let verdict: 'yes' | 'maybe' | 'no' = 'no'
  for (const m of p.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)) {
    const values = assignedValues(text, m[1])
    if (values === null) continue
    for (const v of values) {
      if (/\$\(|`/.test(v) || v === '') { verdict = 'maybe'; continue }
      const vars = new Map(opts.vars ?? [])
      vars.set(m[1], expandVars(v, home, opts.vars))
      if (isProtectedConfigPath(raw, { ...opts, vars })) return 'yes'
    }
  }
  return verdict
}

/** Values assigned to NAME anywhere in the text, or null if never assigned. */
function assignedValues(text: string, name: string): string[] | null {
  if (!text) return null
  const out: string[] = []
  const assign = new RegExp(`(?:^|[\\s;&|(])(?:(?:export|declare|local|readonly|typeset)\\s+(?:-\\w+\\s+)*)?${name}=("[^"]*"|'[^']*'|[^\\s;&|)]*)`, 'g')
  for (const m of text.matchAll(assign)) out.push(m[1].replace(/^(['"])(.*)\1$/s, '$2'))
  const loop = new RegExp(`\\bfor\\s+${name}\\s+in\\s+([^;\\n]*)`, 'g')
  for (const m of text.matchAll(loop)) out.push(...m[1].trim().split(/\s+/))
  if (new RegExp(`\\bread\\b[^;\\n|&]*\\b${name}\\b`).test(text)) out.push('')
  return out.length ? out : null
}

/** Loose textual mention of the real ~/.ist/smon|sbot (see mentionsProtected), bound to a home. */
function mentionRe(home: string): { test: (s: string) => boolean } {
  return { test: (s: string) => mentionsProtected(s, home) }
}

// ─── smon allow ──────────────────────────────────────────────

const SMON_ALLOW_READONLY = new Set(['list', 'ls', 'help', '--help', '-h'])

/** Returns the offending subcommand label, or null. */
export function smonAllowWriteMatch(seg: Segment): string | null {
  if (seg.kind !== 'command') return null
  let w = stripWrappers(seg.words)
  if (!w.length) return null
  let bin = w[0].replace(/^.*\//, '')
  // `node …/smon-cli/dist/index.js allow add …`
  if ((bin === 'node' || bin === 'tsx' || bin === 'bun') && w[1] && /smon/.test(w[1])) {
    w = w.slice(1)
    bin = 'smon'
  }
  if (bin !== 'smon' && !/smon-cli/.test(w[0])) return null
  let rest = w.slice(1)
  while (rest.length && rest[0].startsWith('-')) rest = rest.slice(1)
  if (rest[0] !== 'allow') return null
  const sub = rest[1]
  if (sub === undefined || SMON_ALLOW_READONLY.has(sub)) return null
  return `smon allow ${sub}`
}

const SMON_ALLOW_SCAN = /\bsmon(?:-cli\S*)?\s+(?:-\S+\s+)*allow\s+(?!(?:list|ls|help|--help|-h)\b)\S/

// ─── file writes ─────────────────────────────────────────────

/** Commands that only read (a protected-path mention is fine). */
const READ_ONLY_BINS = new Set([
  'cat', 'head', 'tail', 'less', 'more', 'jq', 'grep', 'egrep', 'fgrep', 'rg', 'ls', 'wc',
  'stat', 'file', 'diff', 'cmp', 'md5sum', 'sha1sum', 'sha256sum', 'readlink', 'realpath',
  'dirname', 'basename', 'echo', 'printf', 'test', '[', 'tree', 'du', 'bat', 'column', 'nl', 'smon',
  // 2026-10-09 (F): pure stdin/stdout filters and no-ops. `cd ~/.ist/smon/logs; … | cut -c1-230`
  // and `… || true` were DENY because every word resolved against the protected cwd.
  'cut', 'tr', 'paste', 'fold', 'rev', 'comm', 'join', 'expand', 'unexpand', 'od', 'xxd', 'hexdump',
  'strings', 'zcat', 'zgrep', 'zless', 'gunzip-c', 'sleep', 'true', 'false', ':', 'date', 'which', 'type',
  'id', 'whoami', 'uname', 'seq', 'expr', 'numfmt', 'pwd', 'tac', 'look', 'iconv', 'base64', 'cksum',
  'b2sum', 'sha512sum', 'lsof', 'ps', 'pgrep', 'env', 'printenv', 'ilogsession', 'isesh', 'imessenger',
])
/** Read-only unless given an output file: `sort -o F` / `sort --output=F`, `uniq IN OUT`. */
function sortUniqDest(bin: string, args: string[]): string | null {
  if (bin === 'sort') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === '-o' || a === '--output') return args[i + 1] ?? null
      const m = /^(?:--output=|-o)(.+)$/.exec(a)
      if (m) return m[1]
    }
    return null
  }
  // uniq [OPTION]… [INPUT [OUTPUT]]
  const ops = operands(args)
  return ops.length >= 2 ? ops[1] : null
}
/** Any operand under a protected dir → write. */
const ANY_OPERAND_BINS = new Set([
  'mv', 'rm', 'rmdir', 'unlink', 'truncate', 'touch', 'chmod', 'chown', 'chgrp', 'mkdir', 'shred', 'tee', 'sponge',
  'vim', 'vi', 'nvim', 'nano', 'emacs', 'ed',
])
/** Only the destination (last operand / -t DIR) is written. */
const DEST_BINS = new Set(['cp', 'install', 'rsync', 'ln', 'scp'])
const IN_PLACE_BINS = new Set(['sed', 'perl', 'ruby'])
const FIND_WRITE_ACTIONS = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprintf', '-fprint0', '-fls'])

/** Redirect targets in a segment (words keep `>` since the lexer does not split on it). */
export function redirectTargets(words: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    const idx = w.search(/>/)
    if (idx < 0) continue
    // take text after the LAST redirect operator in the word
    const m = /(?:\d*|&)(?:>>|>\||>|<>)(&?)([^>]*)$/.exec(w)
    if (!m) continue
    if (m[1] === '&') {
      // `>&2` (fd dup) vs `>&file`
      if (/^\d*-?$/.test(m[2])) continue
    }
    const tgt = m[2]
    if (tgt) out.push(tgt)
    else if (i + 1 < words.length) out.push(words[i + 1])
  }
  return out
}

function operands(args: string[]): string[] {
  const out: string[] = []
  let endOpts = false
  for (const a of args) {
    if (!endOpts && a === '--') { endOpts = true; continue }
    if (!endOpts && a.startsWith('-') && a.length > 1) continue
    if (/>/.test(a)) continue // redirect word, handled separately
    out.push(a)
  }
  return out
}

function hasInPlaceFlag(bin: string, args: string[]): boolean {
  return args.some((a) =>
    a === '--in-place' || a.startsWith('--in-place=') ||
    (/^-[A-Za-z]*i/.test(a) && !a.startsWith('--')) ||
    (bin === 'perl' && /^-[A-Za-z]*i/.test(a)),
  )
}

/**
 * Split sed / perl / ruby args into scripts (program text or script file) and
 * file operands.
 *   sed:       -e S | --expression=S | -f F | --file=F; with neither, the first
 *              non-option operand is the script. `-i[SUF]` / -E / -n … are flags.
 *   perl/ruby: -e/-E CODE (also bundled, e.g. `-pe CODE`, `-ne CODE`); with no
 *              -e, the first non-option operand is the script file.
 * In a bundle, `i` ends the bundle (the rest is the backup suffix).
 */
export function splitScriptArgs(bin: string, args: string[]): { scripts: string[]; files: string[] } {
  const scripts: string[] = []
  const files: string[] = []
  const codeLetters = bin === 'sed' ? 'ef' : 'eE'
  let explicit = false
  let endOpts = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (!endOpts && a === '--') { endOpts = true; continue }
    if (!endOpts && a.startsWith('--')) {
      const m = /^--(expression|file)(?:=(.*))?$/.exec(a)
      if (m && bin === 'sed') {
        explicit = true
        if (m[2] !== undefined) scripts.push(m[2])
        else if (i + 1 < args.length) scripts.push(args[++i])
      }
      continue
    }
    if (!endOpts && a.startsWith('-') && a.length > 1) {
      // walk the bundle: a code letter consumes the rest of the word or the next arg
      for (let j = 1; j < a.length; j++) {
        const c = a[j]
        if (c === 'i') break
        if (codeLetters.includes(c)) {
          explicit = true
          const restOfWord = a.slice(j + 1)
          if (restOfWord) scripts.push(restOfWord)
          else if (i + 1 < args.length) scripts.push(args[++i])
          break
        }
      }
      continue
    }
    if (/>/.test(a)) continue // redirect word, handled separately
    if (!explicit && scripts.length === 0) { scripts.push(a); continue }
    files.push(a)
  }
  return { scripts, files }
}

/**
 * A rules-guard hit.
 *   deny   — a write to the protected config is established → DENY (critical).
 *   review — the command MAY write there (interpreter / unknown program that
 *            mentions the path, unresolved `$VAR` destination, unknown program
 *            run inside a protected cwd, unparseable text) → never approved;
 *            human, or bot when there is no write evidence and routing is
 *            'policy' — but not a critical DENY (2026-10-09: reads of
 *            ~/.ist/smon/{logs,audit} were DENY and re-notified as critical).
 */
export interface GuardHit {
  kind: 'deny' | 'review'
  label: string
  /**
   * review only: the command WRITES somewhere that may be protected (unresolved
   * `$VAR` write destination) → stays with the human. Without it a review is a
   * mention with no write evidence; 'policy' routing (2026-10-09 owner) sends
   * those to the bot (never approved by rule/SAFE).
   */
  writeEvidence?: boolean
}

/** sed `w FILE` / `W FILE` / `s/…/…/w FILE` / `e` (execute) commands. */
const SED_WRITE_CMD = /(?:^|[;{}\s\/0-9$])[wW]\s+\S|\/w\s+\S|(?:^|[;{}\s])e(?:\s|$|;)/

/**
 * Code that plainly writes / deletes files (interpreter one-liners). A `>`
 * right after `=` / `-` is an arrow (`(l) => /re/`, `$o->x`), not a redirect
 * (FP 2026-10-10 smon-mgr-approval: a read-only `npx tsx -e` probe was DENY),
 * and `> 0` (a number) is a comparison. `x > y` stays a hint (fail-closed).
 */
const WRITE_HINT_RE = /writeFile|appendFile|createWriteStream|unlink|rmSync|rmdir|renameSync|copyFile|\.write\(|open\([^)]*,\s*['"][wax+]|shutil\.|os\.remove|os\.rename|Path\([^)]*\)\.(?:write|unlink)|(?<![=\->])>>?\s*(?!\d+(?:\.\d+)?\b(?![./]))[~$/.\w]/
const WRITE_HINT = {
  /** `2>/dev/null`, `>&2`, `2>&1` are not writes. */
  test: (t: string): boolean => WRITE_HINT_RE.test(t.replace(/\d*>>?\s*\/dev\/null|[\d&]*>&\s*[\d-]+/g, ' ')),
}

/**
 * Verdict for one segment: does it write (deny) / possibly write (review) to a
 * protected path?
 */
export function configWriteVerdict(
  seg: Segment,
  ctx: {
    home?: string; cwd?: string; vars?: Map<string, string>; text?: string; realpath?: (p: string) => string | null
    permissionConfig?: (path: string, cwd?: string) => string | null
  } = {},
): GuardHit | null {
  if (seg.kind !== 'command') return null
  const MENTION_RE = mentionRe(ctx.home ?? homedir())
  const prot = (p: string) => isProtectedConfigPath(p, ctx)
  /** a WRITE to `p`: yes → deny, unresolved `$VAR` → review */
  const write = (p: string, label: string): GuardHit | null => {
    const r = protectedness(p, ctx)
    if (r === 'yes') return { kind: 'deny', label }
    if (r === 'maybe') return { kind: 'review', label: `${label} (unresolved variable)`, writeEvidence: true }
    // the session's own CLI permission configuration (adapter-provided)
    const pc = ctx.permissionConfig?.(expandVars(p, ctx.home ?? homedir(), ctx.vars), ctx.cwd)
    if (pc) return { kind: 'deny', label: pc }
    return null
  }

  for (const t of redirectTargets(seg.words)) {
    if (t === '/dev/null' || /^\/dev\/(stdout|stderr|fd\/\d+)$/.test(t)) continue
    const h = write(t, `redirect>${t}`)
    if (h) return h
  }

  const w = stripWrappers(seg.words)
  if (!w.length) return null
  const bin = w[0].replace(/^.*\//, '')
  const args = w.slice(1)

  if (ANY_OPERAND_BINS.has(bin)) {
    for (const op of operands(args)) {
      const h = write(op, `${bin} ${op}`)
      if (h) return h
    }
    return null
  }
  if (DEST_BINS.has(bin)) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if ((a === '-t' || a === '--target-directory') && args[i + 1]) {
        const h = write(args[i + 1], `${bin} -t ${args[i + 1]}`)
        if (h) return h
      }
      const m = /^(?:--target-directory=|-t)(.+)$/.exec(a)
      if (m) {
        const h = write(m[1], `${bin} -t ${m[1]}`)
        if (h) return h
      }
    }
    const ops = operands(args)
    const dest = ops[ops.length - 1]
    if (dest && ops.length >= 2) {
      const h = write(dest, `${bin} -> ${dest}`)
      if (h) return h
    }
    // ln -s target (single operand creates link in cwd) / rsync --remove-source-files
    if (bin === 'rsync' && args.includes('--remove-source-files') && ops.some(prot)) return { kind: 'deny', label: 'rsync --remove-source-files' }
    return null
  }
  if (IN_PLACE_BINS.has(bin)) {
    // Scripts (sed program, perl/ruby -e code, -f/script file) are DATA, not
    // path operands: `s/a{b}/c/` must not glob-match .ist/smon. Only the file
    // operands are path-checked; scripts get the loose MENTION_RE text check.
    const { scripts, files } = splitScriptArgs(bin, args)
    const inPlace = hasInPlaceFlag(bin, args)
    const hit = files.find(prot)
    if (hit && inPlace) return { kind: 'deny', label: `${bin} -i ${hit}` }
    if (inPlace) {
      for (const f of files) {
        const pc = ctx.permissionConfig?.(expandVars(f, ctx.home ?? homedir(), ctx.vars), ctx.cwd)
        if (pc) return { kind: 'deny', label: `${bin} -i ${pc}` }
      }
    }
    const mention = scripts.find((s) => MENTION_RE.test(s))
    if (mention !== undefined && inPlace) return { kind: 'deny', label: `${bin} -i (script mentions protected path)` }
    if (bin === 'sed') {
      // sed without -i prints — except its `w FILE` / `W FILE` / `e` commands.
      if (mention !== undefined && SED_WRITE_CMD.test(mention)) return { kind: 'deny', label: 'sed w (script writes protected path)' }
      return null
    }
    // perl/ruby without -i: code may write anywhere — a human looks.
    if (mention !== undefined) return { kind: WRITE_HINT.test(mention) ? 'deny' : 'review', label: `${bin} (script mentions protected path)` }
    if (hit) return { kind: 'review', label: `${bin} (mentions protected path)` }
    const rest = seg.words.filter((x) => !scripts.includes(x))
    if (rest.some(prot) || rest.some((x) => MENTION_RE.test(x))) return { kind: 'review', label: `${bin} (mentions protected path)` }
    return null
  }
  if (bin === 'dd') {
    const of = args.find((a) => a.startsWith('of='))
    return of ? write(of.slice(3), `dd ${of}`) : null
  }
  if (bin === 'find') {
    const writes = args.some((a) => FIND_WRITE_ACTIONS.has(a))
    if (writes && (args.some(prot) || MENTION_RE.test(seg.text))) return { kind: 'deny', label: 'find -delete/-exec' }
    return null
  }
  if (bin === 'sort' || bin === 'uniq') {
    const dest = sortUniqDest(bin, args)
    return dest ? write(dest, `${bin} -> ${dest}`) : null
  }
  if (READ_ONLY_BINS.has(bin)) return null

  // Fail-closed: any other program (node -e, python3 -c, git -C …) that names a
  // protected path, or that runs inside one. Words are judged as LITERAL paths
  // here (not cwd-resolved: `cd ~/.ist/smon/audit; jq … '<program>'` made the
  // jq program text itself "protected"). Plain write code → deny, else review.
  // Message text (commit messages, PR bodies, chat messages) is DATA: a commit
  // message that says "configured via ~/.ist/sbot/config.json" writes nothing
  // there (FP 2026-10-09 smon-mgr-a-sbot `git add … && git commit -m …`).
  const data = messageWords(bin, args)
  const words = data.size ? seg.words.filter((x) => !data.has(x)) : seg.words
  const text = data.size ? words.join(' ') : seg.text
  const noCwd = { home: ctx.home, vars: ctx.vars, realpath: ctx.realpath }
  const literalHit = words.some((x) => isProtectedConfigPath(x, noCwd))
  if (literalHit || MENTION_RE.test(text)) {
    return { kind: WRITE_HINT.test(text) ? 'deny' : 'review', label: `${bin} (mentions protected path)` }
  }
  if (ctx.cwd && isProtectedConfigPath(ctx.cwd, noCwd)) {
    return { kind: 'review', label: `${bin} (runs in protected cwd ${ctx.cwd})` }
  }
  // interpreter / unknown program WRITING the CLI's own permission config
  // (reading it is allowed): path-like tokens in its text + write code.
  if (ctx.permissionConfig && WRITE_HINT.test(text)) {
    const pc = permissionConfigInText(text, ctx.permissionConfig, ctx.home ?? homedir(), ctx.cwd)
    if (pc) return { kind: 'deny', label: `${bin} writes ${pc}` }
  }
  return null
}

/** First path-like token in `text` that is a CLI permission config (label), or null. */
function permissionConfigInText(
  text: string,
  check: (path: string, cwd?: string) => string | null,
  home: string,
  cwd?: string,
): string | null {
  for (const tok of text.split(/[\s'"`,;()[\]{}=<>|&]+/)) {
    if (!tok || !/[/.]/.test(tok)) continue
    const hit = check(expandVars(tok, home), cwd)
    if (hit) return hit
  }
  return null
}

/** Flags whose value is free message text, per program. */
const MESSAGE_FLAGS: Record<string, Set<string>> = {
  git: new Set(['-m', '--message']),
  gh: new Set(['-b', '--body', '-t', '--title', '--notes']),
  glab: new Set(['-d', '--description', '-t', '--title', '-m', '--message']),
}

/**
 * Words of a command that are message text, not paths: values of message
 * flags (`git commit -m <msg>`, `--message=<msg>`, `-m<msg>`) and the body of
 * `imessenger send <session> <message…>`. File-taking flags (`-F`) stay paths.
 */
export function messageWords(bin: string, args: string[]): Set<string> {
  const out = new Set<string>()
  if (bin === 'imessenger') {
    const sub = args.findIndex((a) => !a.startsWith('-'))
    if (sub >= 0 && args[sub] === 'send') {
      const rest = args.slice(sub + 1).filter((a) => !a.startsWith('-'))
      for (const a of rest.slice(1)) out.add(a)
    }
    return out
  }
  const flags = MESSAGE_FLAGS[bin]
  if (!flags) return out
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (flags.has(a) && i + 1 < args.length) { out.add(args[++i]); continue }
    const eq = a.indexOf('=')
    if (eq > 0 && flags.has(a.slice(0, eq))) { out.add(a); continue }
    if (/^-[mbt]./.test(a) && flags.has(a.slice(0, 2))) out.add(a)
  }
  return out
}

/**
 * Returns a label if this segment writes (or may write) to a protected path,
 * else null. Back-compat wrapper over configWriteVerdict.
 */
export function configWriteMatch(
  seg: Segment,
  ctx: { home?: string; cwd?: string; vars?: Map<string, string>; text?: string } = {},
): string | null {
  return configWriteVerdict(seg, ctx)?.label ?? null
}

// ─── unparseable fallback ────────────────────────────────────

const STATEMENT_SPLIT = /\|\||&&|[;|&\n]|\b(?:do|then|else)\b|\$\(|[()`]/
const WRITE_BINS_RE = new RegExp(`^(?:${[...ANY_OPERAND_BINS, ...DEST_BINS, 'dd'].join('|')})$`)

/**
 * Coarse statement-level judgment for text the segmenter refused. A mention in
 * a statement that writes (write program, in-place flag, redirect, plain write
 * code) → deny; a write statement after `cd <protected>` → deny; any other
 * mention → review (a human still looks — it is never approved).
 */
function unparseableGuard(text: string, home: string): GuardHit | null {
  const MENTION_RE = mentionRe(home)
  let inProtectedCwd = false
  let review: GuardHit | null = null
  for (const raw of text.split(STATEMENT_SPLIT)) {
    const st = raw.trim()
    if (!st) continue
    const words = st.split(/\s+/)
    let k = 0
    while (k < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k])) k++
    const bin = (words[k] ?? '').replace(/^['"]|['"]$/g, '').replace(/^.*\//, '')
    const mentions = MENTION_RE.test(st) || words.some((x) => isProtectedConfigPath(x.replace(/^['"]|['"]$/g, ''), { home }))
    if (bin === 'cd') { inProtectedCwd = mentions; continue }
    // A program that is neither a known reader nor a shell keyword (node -e,
    // python3, git -C …, screen junk like `│`) touching the path: may write.
    const reader = READ_ONLY_BINS.has(bin) || SHELL_WORDS.has(bin) ||
      (bin === 'sed' && !SED_WRITE_CMD.test(st)) ||
      (bin === 'find' && !words.some((x) => FIND_WRITE_ACTIONS.has(x)))
    const inPlace = IN_PLACE_BINS.has(bin) && hasInPlaceFlag(bin, words.slice(k + 1))
    // A reader's quoted arguments are search patterns / data (`grep -rn
    // "renameSync\|\.ist/smon" src` — FP 2026-10-10 smon-mgr-core) and its file
    // operands are INPUT (`sed -e s/x/y/ ~/.ist/smon/a > src/b` — FP 11:18):
    // it writes only to its redirect targets, so only those are judged.
    if (reader && !inPlace) {
      const outs = readerRedirectTargets(st)
      // `>|` is split at the `|` by the coarse statement split: target unseen
      const cutRedirect = /(?<![=\->])>>?\s*$/.test(unquote(st))
      if ((cutRedirect && (mentions || inProtectedCwd)) || outs.some((t) => isProtectedConfigPath(t.replace(/^['"]|['"]$/g, ''), { home }) || MENTION_RE.test(t) ||
          (inProtectedCwd && !t.startsWith('/') && !t.startsWith('~') && !t.startsWith('$')))) {
        return { kind: 'deny', label: 'protected-path write (unparseable)' }
      }
      continue
    }
    const writes = WRITE_BINS_RE.test(bin) || WRITE_HINT.test(st) || inPlace
    if (writes && (mentions || inProtectedCwd)) return { kind: 'deny', label: 'protected-path write (unparseable)' }
    if ((mentions || inProtectedCwd) && bin && !reader) {
      review ??= { kind: 'review', label: `protected-path (unparseable, ${bin})` }
    }
  }
  // Only known readers / shell keywords touch the path: nothing for the guard —
  // the unparseable routing (unparseablePolicy.ts) decides human vs bot.
  return review
}

/**
 * Output redirect targets of a statement (`>`, `>>`, `&>`, `2>`; not `=>` /
 * `->`, not inside quotes, not /dev/null or fd duplications).
 */
export function readerRedirectTargets(st: string): string[] {
  const out: string[] = []
  for (const m of unquote(st).matchAll(/(?<![=\->])>>?\|?\s*([^\s<>&;|()]+)/g)) {
    const t = m[1]
    if (t === '/dev/null' || /^\/dev\/(stdout|stderr|fd\/\d+)$/.test(t)) continue
    out.push(t)
  }
  return out
}

/** Quoted strings blanked (statement text, coarse). */
function unquote(s: string): string {
  return s.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''")
}

const SHELL_WORDS = new Set(['for', 'in', 'do', 'done', 'if', 'then', 'else', 'elif', 'fi', 'while', 'until', 'case', 'esac', '[[', ']]', '{', '}', '!', 'local', 'set'])

// ─── entry point ─────────────────────────────────────────────

/**
 * Evaluate a permission request. Returns the guard label (deny OR review) or
 * null. Back-compat wrapper; the gate uses rulesGuardVerdict.
 */
export function rulesGuard(request: PermissionRequest, opts: RulesGuardOptions = {}): string | null {
  return rulesGuardVerdict(request, opts)?.label ?? null
}

/**
 * Evaluate a permission request → deny / review / null.
 */
export function rulesGuardVerdict(request: PermissionRequest, opts: RulesGuardOptions = {}): GuardHit | null {
  const home = opts.home ?? homedir()
  const realpath = opts.realpath
  const permissionConfig = opts.permissionConfig
  const MENTION_RE = mentionRe(home)
  const target = request.target ?? ''
  if (!target) return null

  if (request.type === 'edit' || request.type === 'write') {
    // target is a file path (Claude Write/Edit) or patch text (apply_patch)
    const patch = target.includes('\n')
    if (!patch && isProtectedConfigPath(target, { home, realpath })) return { kind: 'deny', label: `${request.type}:${target}` }
    // the session's own CLI permission configuration (adapter-provided)
    if (permissionConfig) {
      const written = patch
        ? [...target.matchAll(/^(?:\*\*\* (?:Add|Update|Delete) File:|\*\*\* Move to:|\+\+\+|---)\s+(?:[ab]\/)?(\S.*?)\s*$/gm)].map((m) => m[1])
        : [target]
      for (const p of written) {
        const pc = permissionConfig(p)
        if (pc) return { kind: 'deny', label: `${request.type}:${pc}` }
      }
    }
    if (!MENTION_RE.test(target)) return null
    // Only a real write target is a DENY: a patch file header naming the path
    // (or a single-line target, which IS the written path). A mention in patch
    // BODY text (docs, code mentioning ~/.ist/smon) has no write evidence →
    // review (bot under 'policy' routing).
    const headers = [...target.matchAll(/^(?:\*\*\* (?:Add|Update|Delete) File:|\*\*\* Move to:|\+\+\+|---)\s+(?:[ab]\/)?(\S.*?)\s*$/gm)].map((m) => m[1])
    const written = patch ? headers : [target]
    if (written.some((p) => isProtectedConfigPath(p, { home }) || MENTION_RE.test(p))) {
      return { kind: 'deny', label: `${request.type}:mentions-protected-path` }
    }
    return { kind: 'review', label: `${request.type}:mentions-protected-path (no write target)` }
  }

  if (request.type !== 'bash') return null

  const parsed = segmentCommand(target)
  if (!parsed.ok) {
    if (SMON_ALLOW_SCAN.test(target)) return { kind: 'deny', label: 'smon allow (unparseable)' }
    // CLI permission config written from text we cannot segment: a statement
    // that writes (write program / redirect / in-place / write code) and names it.
    if (permissionConfig) {
      for (const raw of target.split(STATEMENT_SPLIT)) {
        const w0 = raw.trim().split(/\s+/)
        const bin = (w0.find((x) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(x)) ?? '').replace(/^.*\//, '')
        // single-quoted text is data for shell keywords / readers (`for c in 'cp x ~/.claude/settings.json'`
        // lists test strings — FP 2026-10-09 smon-mgr 02:50:41); interpreter code (`python3 -c '…'`) is still scanned
        const st = SHELL_WORDS.has(bin) || READ_ONLY_BINS.has(bin) ? raw.trim().replace(/'[^']*'/g, "''") : raw.trim()
        const w = st.split(/\s+/)
        const inPlace = IN_PLACE_BINS.has(bin) && hasInPlaceFlag(bin, w.slice(1))
        // a reader writes only its redirect targets (its file operands are input)
        if (READ_ONLY_BINS.has(bin) && !inPlace) {
          for (const t of readerRedirectTargets(raw.trim())) {
            const pc = permissionConfigInText(t, permissionConfig, home)
            if (pc) return { kind: 'deny', label: `config-write:${pc} (unparseable)` }
          }
          continue
        }
        const writes = WRITE_BINS_RE.test(bin) || WRITE_HINT.test(st) || /(^|[^<>&\d])>{1,2}(?!&)/.test(st) || inPlace
        if (!writes) continue
        const pc = permissionConfigInText(st, permissionConfig, home)
        if (pc) return { kind: 'deny', label: `config-write:${pc} (unparseable)` }
      }
    }
    if (MENTION_RE.test(target)) return unparseableGuard(target, home)
    return null
  }

  let cwd: string | undefined
  let review: GuardHit | null = null
  const vars = new Map<string, string>()
  for (const s of parsed.segments) {
    if (s.kind === 'assign') {
      for (const a of s.assignments ?? []) vars.set(a.name, expandVars(a.value, home, vars))
      continue
    }
    if (s.kind === 'cd') {
      if (s.cdPath !== undefined) {
        const p = expandVars(s.cdPath, home, vars)
        cwd = p.startsWith('/') || cwd === undefined ? p : `${cwd}/${p}`
      }
      continue
    }
    const sa = smonAllowWriteMatch(s)
    if (sa) return { kind: 'deny', label: sa }
    const cw = configWriteVerdict(s, { home, cwd, vars, text: target, realpath, permissionConfig })
    // a definite write wins over an earlier "maybe": keep scanning after review
    if (cw?.kind === 'deny') return { kind: 'deny', label: `config-write:${cw.label}` }
    // a review with write evidence outranks a mention-only one
    if (cw && (!review || (cw.writeEvidence && !review.writeEvidence))) {
      review = { kind: 'review', label: `config-write:${cw.label}`, ...(cw.writeEvidence ? { writeEvidence: true } : {}) }
    }
  }
  return review
}
