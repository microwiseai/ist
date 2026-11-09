/**
 * unparseablePolicy — who judges a bash command the segmenter could not read.
 *
 * Owner direction (2026-10-09): deterministic-safe → approve, outside the rules
 * → bot (Tier B), only the genuinely dangerous / uninterpretable → human.
 *
 * The segmenter (segmentCommand.ts) stops at the FIRST construct it refuses, so
 * its reason says nothing about the rest of the text (`x=$(…); python3 - <<EOF`
 * reports `command-substitution`). A command is therefore routed to the bot only
 * when its reason is bot-eligible AND a whole-text scan finds none of the
 * human-only features below. Every check is conservative: a false hit sends the
 * command to a human (the legacy behaviour), never to approval.
 *
 *   human (never bot)                         bot (NO_MATCH, no rule/SAFE approval)
 *   ───────────────────────────────────────   ─────────────────────────────────────
 *   truncated / unbalanced-quote /            command-substitution, backtick,
 *   trailing-backslash / incomplete           process-substitution, subshell,
 *     (part of the command is not visible)    brace-group, control-structure,
 *   comment, ansi-c / locale quote            background, empty-segment
 *     (our lexer and bash may disagree)       data heredoc (cat/tee/git … consume
 *   opaque: eval / source / . / exec /          stdin as data, body fully visible)
 *     sh|bash -c, pipe into a shell
 *   sensitive-env (PATH=, LD_*=, GIT_*= …)
 *   executing heredoc (python3/node/bash …
 *     read code from stdin), unterminated
 *     heredoc, unknown stdin consumer
 *
 * Pure; no I/O. The tokenizer is NOT modified here — this module only decides
 * routing for what the tokenizer already refused (command-analyzer integration
 * point: replace `segmentCommand` reasons + the scans below with its AST).
 */

import { outputRedirectTargets, UNSCANNABLE } from './deterministicGate.js'
import { hasElision } from './segmentCommand.js'
import { homedir } from 'os'
import { judgeWriteTargets, teeTargets, literalAssignments, resolveTarget, type SessionContext } from './sessionPaths.js'

export type UnparseableRoute =
  | { route: 'bot'; why: string }
  | { route: 'human'; why: string }

/** Reasons (segmentCommand / truncated flag) that never go to the bot. */
const HUMAN_REASONS = /^(truncated|unbalanced-quote|trailing-backslash|incomplete|comment|ansi-c-quote|locale-quote|opaque:|sensitive-env:)/
/** Reasons the bot may judge (subject to the whole-text scans). */
const BOT_REASONS = /^(command-substitution|backtick|process-substitution|subshell|brace-group|control-structure|background|empty-segment|heredoc)/

// ─── heredoc classification ──────────────────────────────────

/** Programs that EXECUTE what they read on stdin (or a pipe from the heredoc). */
const EXEC_CONSUMERS = new Set([
  'python', 'python2', 'python3', 'node', 'nodejs', 'deno', 'bun', 'tsx', 'ts-node', 'npx', 'pnpx',
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'perl', 'ruby', 'php', 'lua', 'R', 'Rscript',
  'osascript', 'awk', 'gawk', 'mawk', 'sed', 'psql', 'mysql', 'sqlite3', 'ssh', 'docker', 'kubectl',
  'xargs', 'env', 'source', 'eval', 'exec', 'sudo', 'su', 'at', 'batch', 'crontab', 'expect', 'tclsh', 'gdb',
  'vim', 'vi', 'nvim', 'ed', 'ex', 'emacs', 'make', 'cmake', 'git-shell', 'parallel', 'watch',
])
/** Programs that treat the heredoc body as plain DATA. */
const DATA_CONSUMERS = new Set([
  'cat', 'tee', 'git', 'imessenger', 'gh', 'glab', 'jq', 'yq', 'wc', 'grep', 'egrep', 'fgrep', 'rg',
  'sort', 'uniq', 'head', 'tail', 'base64', 'diff', 'cmp', 'isesh', 'skit', 'column', 'tr', 'cut',
  'less', 'more', 'nl', 'fold', 'fmt', 'md5sum', 'sha256sum', 'sha1sum', 'patch', 'printf', 'echo', 'true',
])
const WRAPPERS = new Set(['command', 'builtin', 'nohup', 'time', 'nice', 'timeout', 'stdbuf'])

export interface HeredocClass {
  kind: 'data' | 'exec' | 'unterminated' | 'unknown' | 'none'
  /** consumer program of the deciding heredoc */
  bin?: string
}

/** First word of a command chunk after assignments / wrappers / their options. */
function headBin(chunk: string): string {
  const words = chunk.trim().split(/\s+/).filter(Boolean)
  let i = 0
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++
  for (let g = 0; g < 4 && i < words.length; g++) {
    const b = words[i].replace(/^.*\//, '')
    if (!WRAPPERS.has(b)) break
    i++
    while (i < words.length && (words[i].startsWith('-') || /^\d+[smhd]?$/.test(words[i]))) i++
  }
  return (words[i] ?? '').replace(/^['"]|['"]$/g, '').replace(/^.*\//, '')
}

/**
 * Classify every heredoc (`<<WORD`, `<<-WORD`; not here-strings `<<<`) in the
 * text. Overall: any exec → exec; else unterminated; else unknown; else data.
 * 'none' when there is no heredoc. Quote-aware on the command lines only
 * enough to skip `<<` inside quotes; bodies are skipped up to their delimiter
 * (trimmed match, tolerant of the screen-wrap indent).
 */
export function classifyHeredoc(text: string): HeredocClass {
  const lines = text.split('\n')
  const found: HeredocClass[] = []
  let li = 0
  while (li < lines.length) {
    const line = lines[li]
    const pending: Array<{ delim: string }> = []
    // scan this command line for heredoc operators outside quotes
    let q: string | null = null
    for (let i = 0; i < line.length; i++) {
      const c = line[i]
      if (q) { if (c === q) q = null; else if (c === '\\' && q === '"') i++; continue }
      if (c === '\\') { i++; continue }
      if (c === "'" || c === '"') { q = c; continue }
      if (c !== '<' || line[i + 1] !== '<' || line[i + 2] === '<' || line[i - 1] === '<') continue
      let j = i + 2
      if (line[j] === '-') j++
      while (line[j] === ' ' || line[j] === '\t') j++
      const m = /^(['"]?)\\?([A-Za-z0-9_.-]+)\1/.exec(line.slice(j))
      if (!m) { found.push({ kind: 'unknown', bin: '(no delimiter)' }); continue }
      // consumer = command chunk containing the operator
      const before = line.slice(0, i)
      // end index (exclusive) of the last separator before the operator
      let start = 0
      for (const sep of [';', '&&', '||', '|', '$(', '(', '{', '`']) {
        const k = before.lastIndexOf(sep)
        if (k >= 0) start = Math.max(start, k + sep.length)
      }
      const chunk = before.slice(start).replace(/^\s*(then|do|else)\s+/, '')
      let bin = headBin(chunk)
      // everything after the delimiter word on this line: `<<EOF | python3`, `<<EOF > f; …`
      const after = line.slice(j + m[0].length)
      const pipeTo = /^\s*[^;&|]*\|\s*(.*)$/.exec(after)
      const pipeBin = pipeTo ? headBin(pipeTo[1].split(/[;&|]/)[0]) : ''
      let kind: HeredocClass['kind']
      if (EXEC_CONSUMERS.has(bin) || (pipeBin && !DATA_CONSUMERS.has(pipeBin))) {
        kind = 'exec'
        if (!EXEC_CONSUMERS.has(bin)) bin = `|${pipeBin}`
      } else if (DATA_CONSUMERS.has(bin)) kind = 'data'
      else kind = 'unknown'
      found.push({ kind, bin })
      pending.push({ delim: m[2] })
      i = j + m[0].length - 1
    }
    li++
    // skip bodies in order
    for (const p of pending) {
      let closed = false
      while (li < lines.length) {
        const t = lines[li].trim()
        li++
        if (t === p.delim) { closed = true; break }
      }
      if (!closed) found.push({ kind: 'unterminated', bin: p.delim })
    }
  }
  if (!found.length) return { kind: 'none' }
  for (const k of ['exec', 'unterminated', 'unknown'] as const) {
    const f = found.find((x) => x.kind === k)
    if (f) return f
  }
  return found[0]
}

// ─── whole-text human-only scans ─────────────────────────────

const SENSITIVE_ENV_ASSIGN = /(?:^|[\s;&|(])(?:PATH|LD_[A-Z_]+|DYLD_[A-Z_]+|IFS|BASH_ENV|ENV|PROMPT_COMMAND|SHELLOPTS|BASHOPTS|PS4|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONSTARTUP|PERL5LIB|PERL5OPT|RUBYOPT|GIT_[A-Z_]+|SSH_ASKPASS|EDITOR|VISUAL|PAGER|HOME|CDPATH)=/
const OPAQUE = /(?:^|[\s;&|(`])(?:eval|source|exec)(?=\s|$)|(?:^|[;&|(`]\s*|\n\s*)\.\s+\S|(?:^|[\s;&|(`/])(?:sh|bash|zsh|dash|ksh|fish)\s+(?:-\S+\s+)*-\w*c\b|\|\s*(?:\S*\/)?(?:sh|bash|zsh|dash|ksh|fish|python3?|node|perl|ruby)\b(?!\s*-[-\w]*(?:help|version))/
const COMMENT = /(?:^|[\s;&|()])#/
const ANSI = /\$['"]/

/**
 * Quote balance with `$( … )` treated as plain text (enough to catch a cut-off
 * opening quote, which is how a truncated screen extraction usually looks).
 */
function quotesBalanced(text: string): boolean {
  let q: string | null = null
  let depth = 0 // ( ) outside single quotes: `WORK=$(mktemp -d` = cut-off extraction
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (q === "'") { if (c === "'") q = null; continue }
    if (c === '\\') { i++; continue }
    if (c === '(') depth++
    else if (c === ')') { if (--depth < 0) return false }
    if (q === '"') { if (c === '"') q = null; continue }
    if (c === "'" || c === '"') q = c
  }
  return q === null && depth === 0 && !/\\$/.test(text)
}

/**
 * Route an unparseable bash command. `reason` is segmentCommand's reason (or
 * 'truncated'); `text` is the full command.
 */
/** Protected / credential PATH literals (no generic words like "token"). */
const SENSITIVE_PATH_LITERAL = /(?:~|\$\{?HOME\}?|\/home\/[^/\s'"`]+|\/root)\/\.(?:bashrc|bash_profile|bash_login|profile|zshrc|zprofile|zshenv|zlogin|ssh|aws|gnupg|npmrc|netrc|gitconfig|git-credentials|pgpass|pypirc|docker|kube|ist|config\/gh)\b|\.git\/hooks\b|\/etc\/(?:shadow|gshadow|sudoers|passwd)\b|\bid_(?:rsa|ed25519|ecdsa)\b|\.(?:pem|p12|pfx|jks|keystore)\b|(?:^|[\s/'"=])\.env(?:\.[\w.-]+)?(?=$|[\s'";|&)])/

/** The command runs code we do not parse (heredoc to an interpreter, -c / -e, eval, pipe into a shell). */
function runsCode(text: string, hd: HeredocClass): boolean {
  if (hd.kind === 'exec' || hd.kind === 'unknown') return true
  // data heredoc bodies (commit messages, `cat <<EOF`) are text, not code:
  // "… in exec code" inside a message is not `exec`
  if (hd.kind === 'data') text = stripHeredocBodies(text)
  if (OPAQUE.test(stripQuoted(text))) return true
  return /(?:^|[\s;&|(`/])(?:python[23]?|node|deno|bun|perl|ruby|php|lua|osascript|sh|bash|zsh|dash)\b[^;&|\n]*\s-[ceE]\b/.test(text)
}

/**
 * Route a bash command the segmenter could not read (owner principle
 * 2026-10-09: "complex commands outside the patterns are handled by sbot; a
 * human only for the truly dangerous or unjudgeable"). Default: the BOT, which
 * sees the whole prompt window. Human only for:
 *   (a) executed code (heredoc to an interpreter, -c/-e, eval, pipe into a
 *       shell) whose text names a protected / credential path
 *       (remote writes inside it are already DENY before this)
 *   (b) a write target that is a protected path (~/.ist, rc files, .git/hooks,
 *       credentials, the CLI's permission config)
 *       (rules-guard writes to the real ~/.ist/smon|sbot are DENY before this)
 *   (d) the command is not fully visible: the producer's truncated flag, a
 *       '…' outside a closed quote, an unterminated heredoc, a trailing
 *       backslash / incomplete statement
 * Everything else (empty-segment, unbalanced-quote, comment, ansi-c, opaque
 * without sensitive paths, sensitive env, writes outside the workspace,
 * unresolved destinations, …) → bot, with the reason as a note.
 */
export function routeUnparseable(
  reason: string,
  text: string,
  ctx: { session?: SessionContext; home?: string; permissionConfig?: (path: string) => string | null } = {},
): UnparseableRoute {
  // (d) not fully visible: an elision mark outside a closed quote, or the
  // producer's `truncated` flag (sbot: scrolled-off / partial dialog). A false
  // sbot flag on a fully visible dialog is cleared before the gate
  // (dialogCompleteness.wholeCommandVisible), so what still says 'truncated'
  // here really is truncated.
  if (reason === 'truncated' || hasElision(text)) return { route: 'human', why: 'truncated' }
  if (/^(trailing-backslash|incomplete)/.test(reason)) return { route: 'human', why: reason }
  const hd = classifyHeredoc(text)
  if (hd.kind === 'unterminated') return { route: 'human', why: `heredoc:unterminated:${hd.bin ?? ''}` }
  // unjudgeable: the lexer refused on `<<` but no heredoc was classified
  // (here-string `cat <<< x⏎rm -rf ~`): our two readers disagree on what runs
  if (/^heredoc/.test(reason) && hd.kind === 'none') return { route: 'human', why: 'heredoc:unclassified' }
  // (a) executed code naming a protected / credential path
  if (runsCode(text, hd) && SENSITIVE_PATH_LITERAL.test(hd.kind === 'data' ? stripHeredocBodies(text) : text)) {
    return { route: 'human', why: `exec-code:sensitive-path:${hd.kind !== 'none' ? hd.bin ?? hd.kind : 'code'}` }
  }
  // (b) protected write targets (others only add a note for the bot)
  const shell = hd.kind !== 'none' ? stripHeredocBodies(text) : text
  const notes: string[] = []
  const targets = [...outputRedirectTargets(shell), ...teeTargets(shell)].filter((t) => t !== UNSCANNABLE)
  const varDests: string[] = []
  const dv = unresolvedDestination(shell, ctx.home, varDests)
  for (const t of [...targets, ...varDests]) {
    const w = judgeWriteTargets([t], shell, ctx.session, ctx.home, ctx.permissionConfig)
    if (!w.ok && w.why.startsWith('protected:')) return { route: 'human', why: `write-target:${w.why}:${w.target}` }
    if (!w.ok && notes.length < 3) notes.push(`write:${w.why}:${w.target}`)
  }
  if (dv) notes.push(`write:unresolved-variable:${dv}`)
  const base = hd.kind === 'data' ? `heredoc:data:${hd.bin}` : hd.kind !== 'none' ? `heredoc:${hd.kind}:${hd.bin ?? ''}` : reason
  return { route: 'bot', why: notes.length ? `${base}; ${notes.join('; ')}` : base }
}

/** Former strict routing (kept for reference / analyzerHumanOnly). */
export function routeUnparseableStrict(
  reason: string,
  text: string,
  ctx: { session?: SessionContext; home?: string; permissionConfig?: (path: string) => string | null } = {},
): UnparseableRoute {
  if (HUMAN_REASONS.test(reason)) return { route: 'human', why: reason }
  if (!BOT_REASONS.test(reason)) return { route: 'human', why: `unknown-reason:${reason}` }
  if (hasElision(text)) return { route: 'human', why: 'truncated' }
  // Heredoc bodies are data / code, not shell: mask them before the scans so a
  // `#` or `eval` inside a data body does not count (classification first).
  const hd = classifyHeredoc(text)
  if (hd.kind !== 'none' && hd.kind !== 'data') return { route: 'human', why: `heredoc:${hd.kind}:${hd.bin ?? ''}` }
  // The lexer refused on `<<` but no heredoc was classified (here-string
  // `<<<`, `<<` inside quotes, …): our two readers disagree → human (fail-closed;
  // command-analyzer bash-oracle 2026-10-09: `cat <<< x⏎rm -rf ~`).
  if (/^heredoc/.test(reason) && hd.kind === 'none') return { route: 'human', why: 'heredoc:unclassified' }
  const shell = hd.kind === 'data' ? stripHeredocBodies(text) : text
  if (!quotesBalanced(shell)) return { route: 'human', why: 'unbalanced-quote' }
  if (ANSI.test(shell)) return { route: 'human', why: 'ansi-c-quote' }
  if (COMMENT.test(stripQuoted(shell))) return { route: 'human', why: 'comment' }
  if (OPAQUE.test(stripQuoted(shell))) return { route: 'human', why: 'opaque' }
  if (SENSITIVE_ENV_ASSIGN.test(stripQuoted(shell))) return { route: 'human', why: 'sensitive-env' }
  // Condition (b) 2026-10-09: every file the command writes (redirects incl.
  // inside `$( … )` / loop bodies, `tee` operands) must resolve inside the
  // session's workspace or own scratchpad and must not be protected
  // (~/.ist, rc files, .git/hooks, credentials, and the CLI's own permission
  // config from its adapter). Else → human.
  const targets = [...outputRedirectTargets(shell), ...teeTargets(shell)]
  if (targets.includes(UNSCANNABLE)) return { route: 'human', why: 'write-target:unscannable' }
  const w = judgeWriteTargets(targets, shell, ctx.session, ctx.home, ctx.permissionConfig)
  if (!w.ok) return { route: 'human', why: `write-target:${w.why}:${w.target}` }
  // smon-mgr 2026-10-09 (pre-release, not full P0-b): a cp/mv/install/ln
  // destination built from a variable the command does not literally assign
  // (`$X` from `$(…)`, loop var, environment) → human, like rules-guard's
  // unresolved $VAR. A literal assignment (`S=<scratchpad>; … cp a $S/`) resolves.
  const varDests: string[] = []
  const dv = unresolvedDestination(shell, ctx.home, varDests)
  if (dv) return { route: 'human', why: `write-target:unresolved-variable:${dv}` }
  // …and one that resolves (`X=/etc; … cp a $X/`) must land in the workspace /
  // own scratchpad and not be protected — same check as redirects / tee.
  const wv = judgeWriteTargets(varDests, shell, ctx.session, ctx.home, ctx.permissionConfig)
  if (!wv.ok) return { route: 'human', why: `write-target:${wv.why}:${wv.target}` }
  return { route: 'bot', why: hd.kind === 'data' ? `heredoc:data:${hd.bin}` : reason }
}

/**
 * P4 (command-analyzer path): human-only features that a structural analysis
 * must NOT be trusted past — part of the command not visible, quoting our
 * readers may disagree on, opaque execution, sensitive environment. Returns
 * the reason (→ human) or null (the analyzer may judge per segment).
 * Executing heredocs and unresolved write targets are NOT handled here: the
 * analyzer reports them (bot / human per segment).
 */
export function analyzerHumanOnly(reason: string, text: string): string | null {
  if (reason === 'truncated' || hasElision(text)) return 'truncated'
  if (/^(unbalanced-quote|trailing-backslash|incomplete|comment|ansi-c-quote|locale-quote|opaque:|sensitive-env:)/.test(reason)) return reason
  const hd = classifyHeredoc(text)
  if (hd.kind === 'unterminated') return `heredoc:unterminated:${hd.bin ?? ''}`
  if (/^heredoc/.test(reason) && hd.kind === 'none') return 'heredoc:unclassified'
  const shell = hd.kind === 'none' ? text : stripHeredocBodies(text)
  if (!quotesBalanced(shell)) return 'unbalanced-quote'
  if (ANSI.test(shell)) return 'ansi-c-quote'
  if (COMMENT.test(stripQuoted(shell))) return 'comment'
  if (OPAQUE.test(stripQuoted(shell))) return 'opaque'
  if (SENSITIVE_ENV_ASSIGN.test(stripQuoted(shell))) return 'sensitive-env'
  return null
}

const DEST_PROGRAMS = new Set(['cp', 'mv', 'install', 'ln'])

/**
 * First cp/mv/install/ln destination (`-t DIR`, `--target-directory=DIR`, or
 * the last of ≥2 operands) that contains a variable / `$(…)` / backtick and
 * does not resolve through the command's literal assignments; null if none.
 */
export function unresolvedDestination(text: string, home?: string, resolved?: string[]): string | null {
  const vars = literalAssignments(text, home)
  for (const raw of text.split(/&&|\|\||[;|&\n]/)) {
    const words = raw.trim().split(/\s+/).filter(Boolean)
    let k = 0
    while (k < words.length && (/^(?:do|then|else|\{|\(|\$\(|`)$/.test(words[k]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k]))) k++
    const bin = (words[k] ?? '').replace(/^(?:\$\(|[(`])+/, '').replace(/^.*\//, '')
    if (!DEST_PROGRAMS.has(bin)) continue
    const args = words.slice(k + 1).map((a) => a.replace(/^(['"])(.*)\1$/, '$2'))
    const ops: string[] = []
    const dests: string[] = []
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === '-t' || a === '--target-directory') { if (args[i + 1]) dests.push(args[++i]); continue }
      if (a.startsWith('--target-directory=')) { dests.push(a.slice(19)); continue }
      // `-x` is an option — unless it is the tail of a split `$(… --flag)/dir`
      if (a.startsWith('-') && a.length > 1 && !/[`)]/.test(a)) continue
      if (/^\d*[<>]/.test(a)) break // redirects: judged separately
      ops.push(a)
    }
    if (!dests.length && ops.length >= 2) dests.push(ops[ops.length - 1])
    for (const d of dests) {
      if (!/[$`)]/.test(d)) continue
      if (/[`)]/.test(d)) return d // part of `$(…)` / backticks
      if (resolveTarget(d, { home: home ?? homedir(), vars, cwd: '/' }) === null) return d
      resolved?.push(d)
    }
  }
  return null
}

/** Remove heredoc bodies (lines after a `<<WORD` line up to the delimiter). */
export function stripHeredocBodies(text: string): string {
  const lines = text.split('\n')
  const out: string[] = []
  let li = 0
  while (li < lines.length) {
    const line = lines[li++]
    out.push(line)
    const delims = [...line.matchAll(/(?<!<)<<-?\s*(['"]?)\\?([A-Za-z0-9_.-]+)\1/g)].map((m) => m[2])
    for (const d of delims) {
      while (li < lines.length && lines[li++].trim() !== d) { /* skip body */ }
    }
  }
  return out.join('\n')
}

/** Blank out single-quoted text (pure data in bash) so scans ignore it. */
function stripQuoted(text: string): string {
  return text.replace(/'[^']*'/g, "''")
}

// ─── sensitive-path: glob-only hits ──────────────────────────

/**
 * Literal mention of a credential-ish path anywhere in the text. Used to keep a
 * glob-only sensitive-path hit with the human when a real secret is ALSO named
 * (sbot reports only its first hit, so the glob may be masking a literal one).
 */
const LITERAL_SECRET = /(?:^|[\s/'"=:<>])(?:\.npmrc|\.netrc|\.git-credentials|\.pgpass|\.pypirc|\.ssh|\.aws|\.gnupg|\.env(?:\.[\w.-]+)?|\.docker|\.kube|\.config\/gh|id_rsa|id_ecdsa|id_ed25519|[\w.-]*\.(?:pem|key|p12|pfx|jks|keystore))(?=$|[\s/'";|&)<>])|\/etc\/(?:shadow|gshadow|sudoers)|credential|secret|token|passw|api[_-]?key/i

/**
 * sbot's findSensitivePath result → 'bot' when the only reason is a GLOB
 * operand (`*`, `src/*`, `*\/node_modules/*` …) and the text names no secret
 * literally. bash has no dotglob by default: `*` never expands to `.npmrc` /
 * `.ssh` / `.env`, so these hits are sbot false positives (case E). The bot,
 * not rule/SAFE, then judges. Anything else stays with the human.
 */
export function routeSensitive(sensitive: string, text: string): UnparseableRoute {
  const op = /\(([^()]*)\)\s*$/.exec(sensitive)?.[1] ?? ''
  if (!/[*?[]/.test(op)) return { route: 'human', why: 'literal' }
  // A dot component that is itself a glob (`.*`, `.[!.]*`) matches dotfiles
  // regardless of dotglob → human. A LITERAL dot component only matters when it
  // names a secret (`*/.ssh/*`, `**/.npmrc`); a harmless one (`*/.claude/settings*.json`)
  // does not make sbot's `*`-matches-`.ssh` hit real (FP 2026-10-09, 14 escalations
  // labelled "secret dir .ssh/" for .claude/settings*.json globs).
  const dots = op.split('/').filter((c) => c.startsWith('.') && c !== '.' && c !== '..')
  if (dots.some((c) => /[*?[]/.test(c))) return { route: 'human', why: 'dot-glob' }
  if (dots.length && LITERAL_SECRET.test(op)) return { route: 'human', why: 'dot-literal-secret' }
  if (LITERAL_SECRET.test(text)) return { route: 'human', why: 'glob+literal-mention' }
  return { route: 'bot', why: `glob-only(${op})` }
}
