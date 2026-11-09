/**
 * segmentCommand — pure shell-command segmenter for the Tier D gate.
 *
 * Splits a bash command line into "segments" (simple commands) on the list /
 * pipeline operators `&&`, `||`, `;`, `|`, `|&` and newlines, honouring
 * single quotes, double quotes and backslash escapes. Redirect ampersands
 * (`2>&1`, `>&2`, `&>file`, `&>>file`) are NOT operators.
 *
 * Classification of each segment:
 *   - 'cd'     : leading `cd <path>` — context only (cwd tracking), harmless.
 *   - 'assign' : bare `VAR=value` (no command follows) — env context.
 *   - 'command': anything else — must be judged by the gate.
 *
 * The segmenter is deliberately CONSERVATIVE. Anything it cannot reason about
 * statically yields `{ ok: false, reason }` (unparseable), which the gate maps
 * to NO_MATCH (escalation):
 *   command substitution `$( )` / backticks, process substitution, arithmetic
 *   `$(( ))`, `eval`, `source` / `.`, `exec`, `sh|bash|zsh -c`, subshells
 *   `( … )`, brace groups `{ … }`, heredocs / herestrings (`<<`), control
 *   structures (for/while/until/if/case/select/function …), unbalanced quotes,
 *   comments (word-initial `#`), ANSI-C `$'…'` / locale `$"…"` quoting,
 *   background `&`, trailing line-continuation, and any target showing the
 *   U+2026 elision mark outside a closed quote (screen-truncated command —
 *   tail invisible; see hasElision).
 *
 * No external dependency; no I/O. Pure function.
 */

export type SegmentKind = 'cd' | 'assign' | 'command'

export interface Segment {
  /** Segment source text, trimmed (quotes preserved as written). */
  text: string
  /** Words after quote removal (for command-position analysis). */
  words: string[]
  kind: SegmentKind
  /** For 'cd': the (raw) target path argument, if any. */
  cdPath?: string
  /** For 'assign' / env-prefixed commands: leading NAME=value assignments. */
  assignments?: Array<{ name: string; value: string }>
  /** Operator that preceded this segment ('' for the first). */
  op: string
}

export type SegmentResult =
  | { ok: true; segments: Segment[]; cwd?: string }
  | { ok: false; reason: string }

const CONTROL_KEYWORDS = new Set([
  'for', 'while', 'until', 'if', 'then', 'else', 'elif', 'fi',
  'case', 'esac', 'do', 'done', 'select', 'function', 'coproc', '[[', ']]',
])
const OPAQUE_COMMANDS = new Set(['eval', 'source', '.', 'exec'])
const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'])
/**
 * Env vars whose assignment can change what LATER / the prefixed command
 * actually executes. Assigning them makes the command unparseable (escalate).
 */
const SENSITIVE_ENV = /^(PATH|LD_[A-Z_]+|DYLD_[A-Z_]+|IFS|BASH_ENV|ENV|PROMPT_COMMAND|SHELLOPTS|BASHOPTS|PS4|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONSTARTUP|PERL5LIB|PERL5OPT|RUBYOPT|GIT_[A-Z_]+|SSH_ASKPASS|EDITOR|VISUAL|PAGER|HOME|CDPATH)$/
const ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s

interface RawSegment {
  text: string
  words: string[]
  /** true if the corresponding word was (partly) quoted / escaped. */
  wordQuoted: boolean[]
  op: string
}

/**
 * Lexical pass: split into raw segments, collecting words. Returns an error
 * string for constructs we refuse to interpret.
 */
function lex(input: string): RawSegment[] | string {
  const segs: RawSegment[] = []
  let segStart = 0
  let words: string[] = []
  let wordQuoted: boolean[] = []
  let cur = ''
  let curQuoted = false
  let inWord = false
  let pendingOp = ''

  const endWord = () => {
    if (inWord) {
      words.push(cur)
      wordQuoted.push(curQuoted)
    }
    cur = ''
    curQuoted = false
    inWord = false
  }
  const endSeg = (end: number, op: string): boolean => {
    endWord()
    const text = input.slice(segStart, end).trim()
    if (words.length > 0 || text.length > 0) {
      segs.push({ text, words, wordQuoted, op: pendingOp })
      words = []
      wordQuoted = []
      pendingOp = op
      return true
    }
    // Empty segment. A newline / end-of-input after an operator is a legal
    // continuation (`a &&\n b`) — keep the pending operator. A real operator
    // with nothing before it (`&& b`, `a && || b`, `a ; ; b`) is a syntax error.
    if (op === '\n' || op === '') return true
    return false
  }

  let i = 0
  const n = input.length
  while (i < n) {
    const c = input[i]

    // ── backslash escape (outside quotes) ──
    if (c === '\\') {
      if (i + 1 >= n) return 'trailing-backslash'
      const nx = input[i + 1]
      if (nx === '\n') { i += 2; continue } // line continuation
      cur += nx
      inWord = true
      curQuoted = true
      i += 2
      continue
    }

    // ── single quotes: literal ──
    if (c === "'") {
      const close = input.indexOf("'", i + 1)
      if (close < 0) return 'unbalanced-quote'
      cur += input.slice(i + 1, close)
      inWord = true
      curQuoted = true
      i = close + 1
      continue
    }

    // ── double quotes: $ and ` still active ──
    if (c === '"') {
      let j = i + 1
      let buf = ''
      let closed = false
      while (j < n) {
        const d = input[j]
        if (d === '\\' && j + 1 < n) {
          const e = input[j + 1]
          if (e === '$' || e === '`' || e === '"' || e === '\\') { buf += e; j += 2; continue }
          if (e === '\n') { j += 2; continue }
          buf += d
          j += 1
          continue
        }
        if (d === '`') return 'backtick'
        if (d === '$' && input[j + 1] === '(') return 'command-substitution'
        if (d === '"') { closed = true; break }
        buf += d
        j += 1
      }
      if (!closed) return 'unbalanced-quote'
      cur += buf
      inWord = true
      curQuoted = true
      i = j + 1
      continue
    }

    // ── comments (QA critical 2026-10-07) ──
    // bash starts a comment at an unquoted '#' that begins a word (also right
    // after a redirect operator: `>#x`). The comment text must NOT be lexed as
    // shell — `grep x #'\ntouch pwned #'` would otherwise read `'…'` as one
    // quoted word and hide the real second line. Refuse instead of interpreting.
    // A mid-word '#' (`a#b`, `--format=%h#`) is literal in bash and stays so.
    if (c === '#' && (!inWord || /[<>&]/.test(input[i - 1] ?? ''))) return 'comment'
    // ANSI-C `$'…'` / locale `$"…"` quoting: escape semantics we don't model.
    if (c === '$' && input[i + 1] === "'") return 'ansi-c-quote'
    if (c === '$' && input[i + 1] === '"') return 'locale-quote'

    if (c === '`') return 'backtick'
    if (c === '$' && input[i + 1] === '(') return 'command-substitution'
    if ((c === '<' || c === '>') && input[i + 1] === '(') return 'process-substitution'
    if (c === '(' || c === ')') return 'subshell'
    if (c === '<' && input[i + 1] === '<') return 'heredoc'

    // ── operators ──
    if (c === '&') {
      if (input[i + 1] === '&') {
        if (!endSeg(i, '&&')) return 'empty-segment'
        i += 2
        segStart = i
        continue
      }
      // redirect forms: `>&`, `<&`, `&>`, `&>>`
      const prev = input[i - 1]
      if (prev === '>' || prev === '<' || input[i + 1] === '>') {
        cur += c
        inWord = true
        i += 1
        continue
      }
      return 'background'
    }
    if (c === '|') {
      if (input[i + 1] === '|') {
        if (!endSeg(i, '||')) return 'empty-segment'
        i += 2
      } else if (input[i + 1] === '&') {
        if (!endSeg(i, '|&')) return 'empty-segment'
        i += 2
      } else {
        // `>|` (noclobber override) is a redirect, not a pipe
        if (input[i - 1] === '>') { cur += c; inWord = true; i += 1; continue }
        if (!endSeg(i, '|')) return 'empty-segment'
        i += 1
      }
      segStart = i
      continue
    }
    if (c === ';') {
      if (input[i + 1] === ';') return 'control-structure' // `;;` (case)
      if (!endSeg(i, ';')) return 'empty-segment'
      i += 1
      segStart = i
      continue
    }
    if (c === '\n' || c === '\r') {
      endSeg(i, '\n')
      i += 1
      segStart = i
      continue
    }

    // ── whitespace ──
    if (c === ' ' || c === '\t') {
      endWord()
      i += 1
      continue
    }

    cur += c
    inWord = true
    i += 1
  }
  endSeg(n, '')
  // A trailing binary operator (`a &&`, `a |`) means an incomplete command.
  if (pendingOp && pendingOp !== ';' && pendingOp !== '\n') return 'incomplete'
  return segs
}

/**
 * Does `text` show the CLI's elision mark (U+2026 '…') — i.e. is part of the
 * command possibly invisible?
 *
 * Claude Code elides a long tool-call header by cutting the text and appending
 * '…' (then ')'). A cut never closes a quote it is inside, so an elision mark
 * is always OUTSIDE quotes, inside a quote that never closes, or the last
 * character. A '…' inside a quoted string that is closed afterwards is literal
 * text the author typed (a commit message "Starting/Stopping…", an `echo "…"`)
 * and says nothing about visibility (2026-10-10 setup-mgr-onboard 05:38:46).
 * Bash quoting: '…' has no escapes; "…" honours backslash; a backslash outside
 * quotes escapes the next character.
 */
export function hasElision(text: string): boolean {
  if (!text.includes('…')) return false
  if (/…\s*$/.test(text)) return true
  // A heredoc body whose delimiter line is visible is data the author typed
  // (python `'…'` in a `python3 - <<'EOF'` script); quotes there are not shell
  // quotes. Unterminated bodies are kept (and judged as unterminated elsewhere).
  if (text.includes('<<')) text = dropClosedHeredocBodies(text)
  let q: string | null = null
  let inOpenQuote = false // a '…' seen inside the quote that is currently open
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (q === "'") {
      if (c === "'") { q = null; inOpenQuote = false } else if (c === '…') inOpenQuote = true
      continue
    }
    if (q === '"') {
      if (c === '\\') { i++; continue }
      if (c === '"') { q = null; inOpenQuote = false } else if (c === '…') inOpenQuote = true
      continue
    }
    if (c === '\\') { i++; continue }
    if (c === "'" || c === '"') { q = c; continue }
    if (c === '…') return true
  }
  return q !== null && inOpenQuote
}

function dropClosedHeredocBodies(text: string): string {
  const lines = text.split('\n')
  const out: string[] = []
  let li = 0
  while (li < lines.length) {
    const line = lines[li++]
    out.push(line)
    const delims = [...line.matchAll(/(?<!<)<<-?\s*(['"]?)\\?([A-Za-z0-9_.-]+)\1/g)].map((m) => m[2])
    for (const d of delims) {
      const end = lines.findIndex((l, k) => k >= li && l.trim() === d)
      if (end < 0) return text // unterminated: keep everything
      out.push(lines[end])
      li = end + 1
    }
  }
  return out.join('\n')
}

/**
 * Split a shell command into classified segments.
 */
export function segmentCommand(input: string): SegmentResult {
  // The CLI's screen rendering elides long tool-call commands with U+2026 ("…").
  // An elided command has an invisible tail, so it is never judgeable.
  if (hasElision(input ?? '')) return { ok: false, reason: 'truncated' }
  const raw = lex(input ?? '')
  if (typeof raw === 'string') return { ok: false, reason: raw }

  const env = new Map<string, string>()
  let cwd: string | undefined
  const out: Segment[] = []

  for (const r of raw) {
    if (r.words.length === 0) continue
    const w = r.words

    // Leading assignments (unquoted NAME= prefix on the word).
    const assignments: Array<{ name: string; value: string }> = []
    let k = 0
    while (k < w.length) {
      const m = ASSIGN_RE.exec(w[k])
      // A quoted name part (e.g. `"A"=1`) is not an assignment; we only see the
      // unquoted-word flag, which is good enough: the name itself can't be quoted
      // in a real assignment, and a quoted value still yields an assignment.
      if (!m) break
      assignments.push({ name: m[1], value: m[2] })
      k++
    }
    const cmdWords = w.slice(k)
    const sensitive = assignments.find((a) => SENSITIVE_ENV.test(a.name))
    if (sensitive) return { ok: false, reason: `sensitive-env:${sensitive.name}` }

    if (cmdWords.length === 0) {
      for (const a of assignments) env.set(a.name, a.value)
      out.push({ text: r.text, words: w, kind: 'assign', assignments, op: r.op })
      continue
    }

    const head = cmdWords[0]
    const headQuoted = r.wordQuoted[k]
    if (!headQuoted) {
      if (CONTROL_KEYWORDS.has(head)) return { ok: false, reason: `control-structure:${head}` }
      if (head === '{' || head === '}') return { ok: false, reason: 'brace-group' }
    }
    if (OPAQUE_COMMANDS.has(head)) return { ok: false, reason: `opaque:${head}` }
    if (SHELL_INTERPRETERS.has(head.replace(/^.*\//, '')) && cmdWords.slice(1).some((x) => /^-\w*c\w*$/.test(x))) {
      return { ok: false, reason: `opaque:${head}-c` }
    }
    // `name() ...` function definitions are caught by the '(' check in lex.

    if (head === 'cd' && assignments.length === 0 && r.op !== '|' && r.op !== '|&') {
      const args = cmdWords.slice(1).filter((a) => a !== '--')
      const path = args[0]
      if (path !== undefined) {
        const resolved = path.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m0, name) => env.get(name) ?? m0)
        cwd = resolved.startsWith('/') || resolved.startsWith('~') || cwd === undefined
          ? resolved
          : `${cwd.replace(/\/$/, '')}/${resolved}`
      }
      out.push({ text: r.text, words: w, kind: 'cd', cdPath: path, op: r.op })
      continue
    }

    out.push({
      text: r.text,
      words: w,
      kind: 'command',
      ...(assignments.length ? { assignments } : {}),
      op: r.op,
    })
  }

  return { ok: true, segments: out, ...(cwd !== undefined ? { cwd } : {}) }
}

/**
 * The text a rule should be matched against for a command segment: the segment
 * text with any leading `NAME=value` assignments removed (re-joined from the
 * source text, so quoting in the arguments is preserved as written).
 */
export function commandText(seg: Segment): string {
  if (!seg.assignments?.length) return seg.text
  let t = seg.text
  for (let i = 0; i < seg.assignments.length; i++) {
    // Strip one leading assignment token (value may be quoted).
    t = t.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\])*\s*/s, '')
  }
  return t
}

// ─────────────────────────────────────────────────────────────────────────────
// Remote-write denylist (built-in, segment-level)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Commands that write to a remote / publish artifacts. Found in any segment
 * (command position, after stripping wrapper commands) → DENY (critical).
 * Exempt ONLY for an explicit list — `glpkg publish|pub` and `npm|pnpm publish` —
 * when invoked with `--help` / `-h`, or with a literal `--dry-run` and no
 * `--push true` / `--push=true`. Everything else (yarn, npm run publish,
 * wrangler …) stays DENY.
 */
const WRAPPERS = new Set(['env', 'command', 'builtin', 'nohup', 'time', 'nice', 'xargs', 'timeout', 'stdbuf', 'npx', 'pnpx', 'exec'])

export function stripWrappers(words: string[]): string[] {
  let w = words
  // Strip leading assignments
  while (w.length && ASSIGN_RE.test(w[0])) w = w.slice(1)
  for (let guard = 0; guard < 8 && w.length; guard++) {
    const h = w[0].replace(/^.*\//, '')
    if (!WRAPPERS.has(h)) break
    w = w.slice(1)
    if (h === 'env') { w = skipEnvOptions(w); continue }
    // skip wrapper options / numeric args (timeout 30, nice -n 5, xargs -I{} …)
    while (w.length && (w[0].startsWith('-') || /^\d+[smhd]?$/.test(w[0]) || ASSIGN_RE.test(w[0]))) {
      const opt = w[0]
      w = w.slice(1)
      // options taking a separate value
      if (/^-(n|I|L|P|s|u|k|d|E|i|o|e)$/.test(opt) && w.length) w = w.slice(1)
    }
  }
  return w
}

/**
 * 0.7.1 hotfix: GNU env options. `-C/--chdir` and `-u/--unset` take a value
 * (`env -C /x glpkg publish` runs glpkg, not `/x`); flags `-i -0 -v -`, then
 * NAME=val, `--` ends options. `-S`/unknown options stop here (best effort;
 * sbot ≥ 2.6.11 labels them undeterminable → humanOnly).
 */
function skipEnvOptions(w: string[]): string[] {
  while (w.length) {
    const o = w[0]
    if (o === '--') return w.slice(1)
    if (!o.startsWith('-') && !ASSIGN_RE.test(o)) return w
    w = w.slice(1)
    if (o === '-' || ASSIGN_RE.test(o)) continue
    if (/^--(help|version)$/.test(o)) return []
    if (o.startsWith('--')) {
      if (/^--(ignore-environment|null|debug|list-signal-handling|(ignore|default|block)-signal(=.*)?|(unset|chdir)=.*)$/.test(o)) continue
      if (/^--(unset|chdir)$/.test(o)) { w = w.slice(1); continue }
      return w
    }
    for (let k = 1; k < o.length; k++) {
      if ('i0v'.includes(o[k])) continue
      if (o[k] === 'u' || o[k] === 'C') { if (k === o.length - 1) w = w.slice(1); break }
      return w
    }
  }
  return w
}

/** Drop leading global options like `-C <dir>`, `--no-pager`, `-c k=v`. */
function stripGlobalOpts(args: string[], withValue: RegExp): string[] {
  let a = args
  while (a.length && a[0].startsWith('-')) {
    const o = a[0]
    a = a.slice(1)
    if (withValue.test(o) && a.length) a = a.slice(1)
  }
  return a
}

const MUTATING_HTTP = /^(POST|PUT|PATCH|DELETE)$/i

function httpMethodOf(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    let m = /^(?:-X|--request|--method)$/.exec(a)
    if (m && i + 1 < args.length) return args[i + 1]
    m = /^(?:-X|--request=|--method=)(.+)$/.exec(a)
    if (m) return m[1]
  }
  return undefined
}

/**
 * Publish args (after the subcommand) that cannot publish: `--help` / `-h`, or
 * `--dry-run` with no `--push true` / `--push=true`.
 */
export function isDryRunPublish(args: string[]): boolean {
  if (args.includes('--help') || args.includes('-h')) return true
  if (!args.includes('--dry-run')) return false
  const OFF = /^(false|0|no|off)$/i
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (/^--push=(true|1|yes)$/i.test(a)) return false
    if (a === '--push' && /^(true|1|yes)$/i.test(args[i + 1] ?? '')) return false
    // QA 1002 MED3: any form that switches dry-run OFF voids the exemption —
    // `--no-dry-run`, `--dry-run=false`, `--dry-run false` (value as next arg).
    if (a === '--no-dry-run') return false
    if (/^--dry-run=/.test(a) && OFF.test(a.slice('--dry-run='.length))) return false
    if (a === '--dry-run' && OFF.test(args[i + 1] ?? '')) return false
  }
  return true
}

/**
 * Return a short label if the segment is a remote-write command, else null.
 */
export function remoteWriteMatch(seg: Segment): string | null {
  if (seg.kind !== 'command') return null
  const w = stripWrappers(seg.words)
  if (!w.length) return null
  const bin = w[0].replace(/^.*\//, '').toLowerCase()
  const rest = w.slice(1)

  switch (bin) {
    case 'git': {
      const a = stripGlobalOpts(rest, /^(-C|-c|--git-dir|--work-tree|--namespace)$/)
      if (a[0] === 'push') return 'git push'
      return null
    }
    case 'glpkg': {
      const a = stripGlobalOpts(rest, /^$/)
      if ((a[0] === 'publish' || a[0] === 'pub') && !isDryRunPublish(a.slice(1))) return `glpkg ${a[0]}`
      return null
    }
    case 'npm':
    case 'pnpm': {
      // Dry-run exemption only for a literal `npm|pnpm [-opts] publish … --dry-run`.
      const a = stripGlobalOpts(rest, /^(--filter|-F|-C|--dir|--prefix|-w|--workspace)$/)
      if (a[0] === 'publish' && isDryRunPublish(a.slice(1))) return null
      return rest.includes('publish') ? `${bin} publish` : null
    }
    case 'yarn':
      // Conservative: `publish` anywhere in the args (npm publish, pnpm -r
      // publish, yarn npm publish, yarn workspace x publish, npm run publish).
      return rest.includes('publish') ? `${bin} publish` : null
    case 'skit':
      return rest[0] === 'publish' ? 'skit publish' : null
    case 'snapshot':
      return rest[0] === 'publish' || rest[0] === 'release' ? `snapshot ${rest[0]}` : null
    case 'wrangler':
      return rest.includes('deploy') || rest.includes('publish') ? 'wrangler deploy' : null
    case 'gh':
    case 'glab': {
      const a = stripGlobalOpts(rest, /^(-R|--repo)$/)
      if (bin === 'gh' && a[0] === 'pr' && (a[1] === 'create' || a[1] === 'merge')) return `gh pr ${a[1]}`
      if (bin === 'glab' && a[0] === 'mr' && (a[1] === 'create' || a[1] === 'merge')) return `glab mr ${a[1]}`
      if (a[0] === 'release' && a[1] === 'create') return `${bin} release create`
      if (a[0] === 'api') {
        const m = httpMethodOf(a.slice(1))
        if (m && MUTATING_HTTP.test(m)) return `${bin} api -X ${m.toUpperCase()}`
      }
      return null
    }
    case 'curl': {
      const m = httpMethodOf(rest)
      if (m && MUTATING_HTTP.test(m)) return `curl -X ${m.toUpperCase()}`
      return null
    }
    default:
      return null
  }
}

/**
 * Coarse whole-string remote-write scan, used ONLY when the command is
 * unparseable (so segments are unavailable): e.g. `x=$(git push)` or a heredoc
 * feeding a script. Conservative — may flag quoted data too (DENY → human).
 */
const REMOTE_WRITE_FALLBACK: Array<[RegExp, string]> = [
  [/\bgit\b(?:\s+-[Cc]\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+push\b/, 'git push'],
  [/\bglpkg\s+pub(?:lish)?\b/, 'glpkg publish'],
  [/\b(?:npm|pnpm|yarn)\b[^;&|\n]*\spublish\b/, 'npm publish'],
  [/\bskit\s+publish\b/, 'skit publish'],
  [/\bsnapshot\s+(?:publish|release)\b/, 'snapshot publish'],
  [/\bwrangler\b[^;&|\n]*\s(?:deploy|publish)\b/, 'wrangler deploy'],
  [/\bgh\s+(?:pr\s+(?:create|merge)|release\s+create)\b/, 'gh pr/release'],
  [/\b(?:gh|glab)\s+api\b[^;&|\n]*(?:-X\s*|--method[=\s])['"]?(?:POST|PUT|PATCH|DELETE)\b/i, 'gh api write'],
  [/\bcurl\b[^;&|\n]*(?:-X\s*|--request[=\s])['"]?(?:POST|PUT|PATCH|DELETE)\b/i, 'curl write'],
]

/** Occurrences (scan side) of the publish commands whose dry-run form may be exempt. */
const PUBLISH_OCCURRENCE: Record<string, RegExp> = {
  'glpkg publish': /\bglpkg\s+pub(?:lish)?\b[^;&|\n`)]*/g,
  'npm publish': /\b(?:npm|pnpm|yarn)\b[^;&|\n`)]*?\spublish\b[^;&|\n`)]*/g,
}
/** Exempt shape: `glpkg pub[lish] …` or `npm|pnpm [-opts] publish …` (never yarn). */
const EXEMPT_SHAPE = /^(?:glpkg\s+pub(?:lish)?|(?:npm|pnpm)\s+(?:-\S+\s+)*publish)(\s|$)/

/** Programs whose quoted arguments are message / data text, never executed. */
const DATA_QUOTE_PROGRAMS = new Set(['imessenger', 'echo', 'printf', 'git', 'gh', 'glab', 'isesh', 'ilogsession'])

/**
 * Blank out the CONTENT of quoted arguments of data/message programs
 * (`imessenger send w "… bare glpkg publish …"`, `git commit -m "…"`), keeping
 * quotes and length. `$( … )` / backticks inside double quotes still execute and
 * are kept. Quote-aware statement tracking (separators outside quotes). FP
 * 2026-10-09: general-mgr's approval message mentioning 'glpkg publish' was
 * DENY'd as remote-write (unparseable fallback scan).
 */
export function maskDataQuotes(text: string, opts: { flatten?: boolean } = {}): string {
  let out = ''
  let i = 0
  let program = ''
  let word = ''
  const flushWord = () => {
    if (word && !program && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) program = word.replace(/^.*\//, '')
    word = ''
  }
  while (i < text.length) {
    const c = text[i]
    if (c === "'" || c === '"') {
      const q = c
      let j = i + 1
      let body = ''
      while (j < text.length && text[j] !== q) {
        if (q === '"' && text[j] === '\\' && j + 1 < text.length) { body += text[j] + text[j + 1]; j += 2; continue }
        body += text[j]
        j++
      }
      // `program` is set once the statement's first word is complete, so a quoted
      // program name itself is never masked
      const data = DATA_QUOTE_PROGRAMS.has(program)
      if (data) {
        // keep command substitutions inside double quotes
        // (an escaped `\$(` / `` \` `` is literal text in bash, not a substitution)
        const keep = q === '"' ? body.replace(/(?<!\\)\$\((?:[^()]|\([^()]*\))*\)|(?<!\\)`[^`]*`/g, (m) => '\u0000' + m + '\u0000') : body
        const masked = keep.split('\u0000').map((part, k) => (k % 2 === 1 ? part : part.replace(opts.flatten ? /[\s\S]/g : /[^\n]/g, ' '))).join('')
        out += q + masked + (j < text.length ? q : '')
      } else {
        out += text.slice(i, j + 1)
      }
      word += 'Q' // a quoted word counts as a word
      i = j + 1
      continue
    }
    if (/[;&|\n()`]/.test(c)) { flushWord(); program = ''; out += c; i++; continue }
    if (/\s/.test(c)) { flushWord(); out += c; i++; continue }
    word += c
    out += c
    i++
  }
  return out
}

export function remoteWriteScan(text: string): string | null {
  text = maskDataQuotes(text)
  for (const [re, label] of REMOTE_WRITE_FALLBACK) {
    if (!re.test(text)) continue
    if (label === 'glpkg publish' || label === 'npm publish') {
      // Exempt only when EVERY occurrence is an exempt dry-run form.
      if (allPublishesDryRun(text, label)) continue
    }
    return label
  }
  return null
}

function allPublishesDryRun(text: string, label: string): boolean {
  const occ = [...text.matchAll(PUBLISH_OCCURRENCE[label])].map((m) => m[0].trim())
  return occ.length > 0 && occ.every((o) => EXEMPT_SHAPE.test(o) && isDryRunPublish(o.split(/\s+/)))
}
