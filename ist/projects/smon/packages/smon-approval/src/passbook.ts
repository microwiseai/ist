/**
 * passbook — smon's own auto-approval rulebook (design: docs/passbook-design.md §1-2).
 *
 * Pure module: no I/O. The store (~/.ist/smon/passbook.json) is read/written by
 * smon-cli; this module only parses, validates and judges.
 *
 *   effect : pass (approval decided) | hold (always a human, bot not consulted)
 *            | block (escalate as DENY)
 *   scope  : fleet | profile:<p> | session:<name|glob> | crew:<manager>
 *   match  : { re } | { cmd } | { script, sha256? }   (bash commands, paths)
 *            | { url } | { domain }                     (fetch requests only)
 *
 * Conflict rules (§2.2): effect strength first — block > hold > pass — no
 * matter how narrow the weaker entry's scope; within the winning effect the
 * most specific scope (then the newest `at`) is the representative entry.
 */

// ─── types ───────────────────────────────────────────────────

export const PASSBOOK_SCHEMA_VERSION = 1

export type PassEffect = 'pass' | 'hold' | 'block'

export const PASS_EFFECTS: readonly PassEffect[] = ['pass', 'hold', 'block']

export type PassScope =
  | { kind: 'fleet' }
  | { kind: 'profile'; name: string }
  | { kind: 'session'; glob: string } // exact name or glob with '*'
  | { kind: 'crew'; manager: string }

export type PassMatch =
  /** Regex on the command text. `ignoreCase` exists only for migrated legacy patterns. */
  | { re: string; ignoreCase?: boolean }
  /** Program words: `"imessenger send"` matches `imessenger send x 'y'`. */
  | { cmd: string }
  /** Absolute script path (optionally pinned by sha256 of its contents). */
  | { script: string; sha256?: string }
  /**
   * Fetch only: URL prefix on a path boundary (`https://a.com/docs` matches
   * `https://a.com/docs`, `…/docs/x`, `…/docs?q` — not `…/docs-x`, not
   * `https://a.com.evil/`). http(s) only.
   */
  | { url: string }
  /** Fetch only: exact host (`openai.com`) or any subdomain (`*.openai.com`, apex excluded). */
  | { domain: string }

export interface PassEntry {
  id: string
  scope: PassScope
  effect: PassEffect
  match: PassMatch
  /** 'segment' (default): each command segment; 'whole': the whole request text. */
  reach?: 'segment' | 'whole'
  /**
   * 'crew': the command answers another session T (`<prog> <sub> T …`, e.g.
   * `imessenger send T …`) and only matches when manager(T) == the caller (§6).
   * Allowed only under crew:/session: scopes.
   */
  answer?: 'crew'
  by: string
  at: string
  note?: string
  from?: string | null
}

export interface PassbookFile {
  schemaVersion: typeof PASSBOOK_SCHEMA_VERSION
  entries: PassEntry[]
}

/** Who a request comes from (resolved by the caller; absent fields ⇒ selectors needing them do not apply). */
export interface SessionIdentity {
  name: string
  profile?: string
  manager?: string
}

/** One command (segment) or the whole request text, as handed to `judge`. */
export interface PassCommand {
  text: string
  /** Words after quote removal; derived from `text` when absent. */
  words?: string[]
  /** true = the whole request text (only reach:'whole' entries apply). */
  whole?: boolean
  /**
   * true = `text` is the URL of a fetch request: only url/domain entries apply
   * (reach ignored); url/domain entries never apply to anything else.
   */
  url?: boolean
}

/** Injected I/O for matchers that need it (kept out of this pure module). */
export interface PassJudgeContext {
  /** sha256 hex of a file's contents, or null when unreadable. */
  hashFile?: (absPath: string) => string | null
  /** manager of a session (answer:'crew'). */
  managerOf?: (session: string) => string | undefined
  /**
   * @ist/command-analyzer `programWords` (program after assignments/wrappers,
   * options kept). When given it replaces the temporary local normalizer.
   */
  programWords?: (words: string[]) => string[]
}

/** `[basename(program), …non-option args]` from analyzer program words. */
function cmdWords(words: string[], ctx: PassJudgeContext): string[] {
  if (!ctx.programWords) return programWords(words)
  const w = ctx.programWords(words)
  if (!w.length) return []
  return [w[0].replace(/^.*\//, ''), ...w.slice(1).filter((a) => !(a.startsWith('-') && a.length > 1))]
}

export interface PassJudgement {
  effect: PassEffect
  /** Representative entry (§2.2). */
  entry: PassEntry
  /** Every matching entry (all effects), most specific first. */
  matched: PassEntry[]
}

export interface PassbookView {
  readonly identity: SessionIdentity
  /** Entries applicable to this session, most specific first. */
  readonly entries: readonly PassEntry[]
  judge(cmd: PassCommand, ctx?: PassJudgeContext): PassJudgement | null
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string }

// ─── scope ───────────────────────────────────────────────────

const NAME_RE = /^[A-Za-z0-9._-]+$/
const GLOB_RE = /^[A-Za-z0-9._*-]+$/

/** ist tmux sessions are `ist--<name>`; selectors use the bare name. */
function bareName(s: string): string {
  return s.startsWith('ist--') ? s.slice(5) : s
}

/** Parse `fleet | profile:<p> | session:<name|glob> | crew:<manager>`. `session:*` → fleet. */
export function parseScope(input: string): ParseResult<PassScope> {
  const s = String(input ?? '').trim()
  if (s === 'fleet') return { ok: true, value: { kind: 'fleet' } }
  const i = s.indexOf(':')
  const usage = 'expected fleet | profile:<p> | session:<name|glob> | crew:<manager>'
  if (i <= 0) return { ok: false, error: `invalid scope '${s}' (${usage})` }
  const kind = s.slice(0, i)
  const val = s.slice(i + 1).trim()
  if (!val) return { ok: false, error: `scope '${s}' needs a value (${usage})` }
  switch (kind) {
    case 'profile':
      return NAME_RE.test(val) ? { ok: true, value: { kind: 'profile', name: val } } : { ok: false, error: `invalid profile name '${val}'` }
    case 'session': {
      const v = bareName(val)
      if (v === '*') return { ok: true, value: { kind: 'fleet' } }
      return GLOB_RE.test(v) ? { ok: true, value: { kind: 'session', glob: v } } : { ok: false, error: `invalid session name/glob '${val}'` }
    }
    case 'crew': {
      const v = bareName(val)
      return NAME_RE.test(v) ? { ok: true, value: { kind: 'crew', manager: v } } : { ok: false, error: `invalid manager name '${val}'` }
    }
    default:
      return { ok: false, error: `unknown scope kind '${kind}' (${usage})` }
  }
}

export function formatScope(scope: PassScope): string {
  switch (scope.kind) {
    case 'fleet': return 'fleet'
    case 'profile': return `profile:${scope.name}`
    case 'session': return `session:${scope.glob}`
    case 'crew': return `crew:${scope.manager}`
  }
}

/** Higher = narrower. Reporting/representative order only — never changes a verdict. */
export function scopeSpecificity(scope: PassScope): number {
  switch (scope.kind) {
    case 'session': return scope.glob.includes('*') ? 3 : 4
    case 'crew': return 2
    case 'profile': return 2
    case 'fleet': return 1
  }
}

function globMatch(glob: string, name: string): boolean {
  const re = new RegExp('^' + glob.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\-]/g, '\\$&')).join('.*') + '$')
  return re.test(name)
}

/** Does `scope` apply to the session `who`? (crew:M covers M's workers, not M itself.) */
export function scopeApplies(scope: PassScope, who: SessionIdentity): boolean {
  const name = bareName(who.name)
  switch (scope.kind) {
    case 'fleet': return true
    case 'profile': return !!who.profile && who.profile === scope.name
    case 'session': return globMatch(scope.glob, name)
    case 'crew': return !!who.manager && bareName(who.manager) === scope.manager && name !== scope.manager
  }
}

// ─── schema / validation ─────────────────────────────────────

const EFFECT_RANK: Record<PassEffect, number> = { pass: 1, hold: 2, block: 3 }

/**
 * The on-disk entry → in-memory entry. smon-cli stores `scope` as TEXT
 * (`fleet`, `crew:smon-mgr`, … — smon-cli passbook/store.ts serializeEntry) and
 * `from: null`; the object form `{kind,…}` is accepted too. Returns the
 * normalized entry or an error.
 */
export function normalizeEntry(raw: unknown): { ok: true; entry: PassEntry } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'entry is not an object' }
  const x = { ...(raw as Record<string, unknown>) }
  if (typeof x.scope === 'string') {
    const s = parseScope(x.scope)
    if (!s.ok) return { ok: false, error: s.error }
    x.scope = s.value
  }
  const err = validateEntry(x)
  return err ? { ok: false, error: err } : { ok: true, entry: x as unknown as PassEntry }
}

/** Validation error for one (object-scope) entry, or null when valid. */
export function validateEntry(e: unknown): string | null {
  if (!e || typeof e !== 'object') return 'entry is not an object'
  const x = e as Record<string, unknown>
  if (typeof x.id !== 'string' || !x.id) return 'missing id'
  if (!PASS_EFFECTS.includes(x.effect as PassEffect)) return `invalid effect '${String(x.effect)}' (pass | hold | block)`
  if (typeof x.scope === 'string') return 'scope is text — use normalizeEntry / parsePassbook'
  const sc = x.scope as PassScope | undefined
  if (!sc || typeof sc !== 'object' || !['fleet', 'profile', 'session', 'crew'].includes((sc as { kind?: string }).kind ?? '')) return 'invalid scope'
  const re = parseScope(formatScope(sc))
  if (!re.ok) return re.error
  const m = x.match as Record<string, unknown> | undefined
  if (!m || typeof m !== 'object') return 'missing match'
  const kinds = ['re', 'cmd', 'script', 'url', 'domain'].filter((k) => k in m)
  if (kinds.length !== 1) return 'match needs exactly one of re | cmd | script | url | domain'
  if ('url' in m && (typeof m.url !== 'string' || !parseHttpUrl(m.url))) return 'match.url must be an http(s) URL'
  if ('domain' in m && (typeof m.domain !== 'string' || !DOMAIN_RE.test(m.domain))) return "match.domain must be a host name (or '*.' + host name)"
  if ('re' in m) {
    if (typeof m.re !== 'string' || !m.re) return 'match.re must be a non-empty string'
    try { new RegExp(m.re) } catch (err) { return `invalid regex: ${(err as Error).message}` }
  }
  if ('cmd' in m && (typeof m.cmd !== 'string' || !normalizeCmdPattern(m.cmd).length)) return 'match.cmd must name a program'
  if ('script' in m) {
    if (typeof m.script !== 'string' || !m.script.startsWith('/')) return 'match.script must be an absolute path'
    if (m.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(String(m.sha256))) return 'match.sha256 must be 64 hex chars'
  }
  if (x.reach !== undefined && x.reach !== 'segment' && x.reach !== 'whole') return `invalid reach '${String(x.reach)}'`
  // (owner 2026-10-09 decision-guard-crew-1009: the fleet/profile storage refusal
  //  for answer:'crew' / 'imessenger cancel' pass entries is removed — imessenger
  //  and isesh are a built-in fleet pass in the gate)
  if (x.answer !== undefined) {
    if (x.answer !== 'crew') return `invalid answer '${String(x.answer)}'`
    if (!('cmd' in m)) return "answer:'crew' needs a cmd match"
  }
  if (typeof x.by !== 'string' || !x.by) return 'missing by'
  if (typeof x.at !== 'string' || !x.at) return 'missing at'
  return null
}

export type PassbookParse =
  | { ok: true; entries: PassEntry[]; invalid: Array<{ index: number; id?: string; error: string }> }
  | { ok: false; error: string }

/**
 * Parse a passbook.json document. An unknown schemaVersion / malformed root is
 * an error (caller: read as empty, refuse writes). Individually invalid entries
 * are dropped and reported.
 */
export function parsePassbook(doc: unknown): PassbookParse {
  if (!doc || typeof doc !== 'object') return { ok: false, error: 'passbook root is not an object' }
  const d = doc as Record<string, unknown>
  if (d.schemaVersion !== PASSBOOK_SCHEMA_VERSION) return { ok: false, error: `unsupported schemaVersion ${String(d.schemaVersion)}` }
  // smon-cli treats a missing `entries` as empty (same here)
  if (d.entries !== undefined && !Array.isArray(d.entries)) return { ok: false, error: 'entries is not an array' }
  const entries: PassEntry[] = []
  const invalid: Array<{ index: number; id?: string; error: string }> = []
  const ids = new Set<string>()
  ;((d.entries as unknown[] | undefined) ?? []).forEach((e, index) => {
    const n = normalizeEntry(e)
    const err = !n.ok ? n.error : ids.has(n.entry.id) ? 'duplicate id' : null
    if (err || !n.ok) { invalid.push({ index, id: (e as { id?: string })?.id, error: err ?? 'invalid' }); return }
    ids.add(n.entry.id)
    entries.push(n.entry)
  })
  return { ok: true, entries, invalid }
}

/**
 * Adapter: legacy allow-patterns (`smon allow` / AutoApproveRules regexes) as
 * fleet pass entries. Keeps their case-insensitive matching.
 */
export function passEntriesFromPatterns(patterns: string[], at: string = new Date(0).toISOString()): PassEntry[] {
  const out: PassEntry[] = []
  patterns.forEach((p, i) => {
    try { new RegExp(p, 'i') } catch { return }
    out.push({
      id: `legacy_${i}`,
      scope: { kind: 'fleet' },
      effect: 'pass',
      match: { re: p, ignoreCase: true },
      by: 'owner',
      at,
      from: 'legacy:allow-patterns',
    })
  })
  return out
}

// ─── command normalization (TODO P4: replace with command-analyzer programWords) ───

/** Prefix wrappers that run their argument command. */
const WRAPPERS = new Set(['command', 'builtin', 'nohup', 'time', 'nice', 'timeout', 'stdbuf', 'env', 'sudo', 'exec'])
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/

/** Minimal quote-aware word splitter (single/double quotes, backslash). */
export function splitWords(text: string): string[] {
  const out: string[] = []
  let cur = ''
  let has = false
  let q: string | null = null
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (q) {
      if (c === q) { q = null; continue }
      if (c === '\\' && q === '"' && i + 1 < text.length) { cur += text[++i]; continue }
      cur += c
      continue
    }
    if (c === "'" || c === '"') { q = c; has = true; continue }
    if (c === '\\' && i + 1 < text.length) { cur += text[++i]; has = true; continue }
    if (/\s/.test(c)) { if (has || cur) out.push(cur); cur = ''; has = false; continue }
    cur += c
  }
  if (has || cur) out.push(cur)
  return out
}

/**
 * Program words of one command: leading assignments and wrappers (with their
 * options / numeric args) dropped, program reduced to its basename, then the
 * non-option words that follow. `timeout 30 imessenger send x 'y'` →
 * ['imessenger', 'send', 'x', 'y'].
 *
 * Fallback only: when the gate has the command-analyzer injected
 * (TierDOptions.analyzer) its `programWords` is used instead (PassJudgeContext).
 * TODO(analyzer release): drop this once @ist/command-analyzer is a dependency.
 */
export function programWords(words: string[]): string[] {
  let w = words
  while (w.length && ASSIGN.test(w[0])) w = w.slice(1)
  for (let g = 0; g < 8 && w.length; g++) {
    const h = w[0].replace(/^.*\//, '')
    if (!WRAPPERS.has(h)) break
    w = w.slice(1)
    while (w.length && (w[0].startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(w[0]) || ASSIGN.test(w[0]))) w = w.slice(1)
  }
  if (!w.length) return []
  return [w[0].replace(/^.*\//, ''), ...w.slice(1).filter((a) => !(a.startsWith('-') && a.length > 1))]
}

function normalizeCmdPattern(cmd: string): string[] {
  return cmd.trim().split(/\s+/).filter(Boolean)
}

/** The program as written (path kept) after assignments/wrappers — for script matching. */
function programPath(words: string[]): { prog: string; rest: string[] } | null {
  let w = words
  while (w.length && ASSIGN.test(w[0])) w = w.slice(1)
  for (let g = 0; g < 8 && w.length; g++) {
    const h = w[0].replace(/^.*\//, '')
    if (!WRAPPERS.has(h)) break
    w = w.slice(1)
    while (w.length && (w[0].startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(w[0]) || ASSIGN.test(w[0]))) w = w.slice(1)
  }
  return w.length ? { prog: w[0], rest: w.slice(1) } : null
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash'])

// ─── fetch URLs ──────────────────────────────────────────────

const DOMAIN_RE = /^(\*\.)?[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/

/** An http(s) URL without credentials, or null. */
export function parseHttpUrl(text: string): URL | null {
  let u: URL
  try { u = new URL(String(text ?? '').trim()) } catch { return null }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  if (u.username || u.password) return null
  return u
}

function isUrlMatch(m: PassMatch): m is { url: string } | { domain: string } {
  return 'url' in m || 'domain' in m
}

function matchUrl(m: { url: string } | { domain: string }, text: string): boolean {
  const u = parseHttpUrl(text)
  if (!u) return false
  if ('domain' in m) {
    const host = u.hostname.toLowerCase()
    const d = m.domain.toLowerCase()
    return d.startsWith('*.') ? host.endsWith(d.slice(1)) && host.length > d.length - 1 : host === d
  }
  const p = parseHttpUrl(m.url)
  if (!p) return false
  const want = p.href
  const have = u.href
  if (!have.startsWith(want)) return false
  return want.endsWith('/') || have.length === want.length || '/?#'.includes(have[want.length])
}

// ─── matching ────────────────────────────────────────────────

/** Does one entry's `match` (and answer condition) hold for `cmd`? Scope/reach are not checked here. */
export function matchEntry(entry: PassEntry, cmd: PassCommand, who: SessionIdentity, ctx: PassJudgeContext = {}): boolean {
  const m = entry.match
  // fetch URLs and commands never cross: a bash rule can't pass a URL and vice versa
  if (isUrlMatch(m) !== (cmd.url === true)) return false
  if (isUrlMatch(m)) return matchUrl(m, cmd.text)
  if ('re' in m) {
    let re: RegExp
    try { re = new RegExp(m.re, m.ignoreCase ? 'i' : '') } catch { return false }
    if (!re.test(cmd.text)) return false
    return entry.answer ? answerOk(cmd, who, ctx, 0) : true
  }
  const words = cmd.words ?? splitWords(cmd.text)
  if ('cmd' in m) {
    const want = normalizeCmdPattern(m.cmd)
    const have = cmdWords(words, ctx)
    if (want.length === 0 || have.length < want.length) return false
    for (let i = 0; i < want.length; i++) if (have[i] !== want[i]) return false
    return entry.answer ? answerOk(cmd, who, ctx, want.length) : true
  }
  // script
  const p = programPath(words)
  if (!p) return false
  let path = p.prog
  if (SHELLS.has(path.replace(/^.*\//, ''))) {
    const arg = p.rest.find((a) => !a.startsWith('-'))
    if (!arg || p.rest.some((a) => /^-\w*c$/.test(a))) return false // `bash -c …` is not a script run
    path = arg
  }
  if (path !== m.script) return false
  if (m.sha256) {
    const h = ctx.hashFile?.(m.script) ?? null
    if (h !== m.sha256) return false
  }
  return entry.answer ? answerOk(cmd, who, ctx, 1) : true
}

/** answer:'crew' — the first word after the matched program words is the target session; its manager must be the caller. */
function answerOk(cmd: PassCommand, who: SessionIdentity, ctx: PassJudgeContext, skip: number): boolean {
  const pw = cmdWords(cmd.words ?? splitWords(cmd.text), ctx)
  const target = pw[Math.max(skip, 1)]
  if (!target || !ctx.managerOf) return false
  const mgr = ctx.managerOf(bareName(target))
  return !!mgr && bareName(mgr) === bareName(who.name)
}

function byRepresentative(a: PassEntry, b: PassEntry): number {
  const s = scopeSpecificity(b.scope) - scopeSpecificity(a.scope)
  if (s) return s
  return b.at < a.at ? -1 : b.at > a.at ? 1 : 0
}

/**
 * Entries applicable to `who`, with a `judge` that applies the conflict rules:
 * block > hold > pass (strength first), representative = most specific, then newest.
 */
export function viewFor(entries: readonly PassEntry[], who: SessionIdentity): PassbookView {
  const applicable = entries.filter((e) => scopeApplies(e.scope, who)).sort(byRepresentative)
  return {
    identity: who,
    entries: applicable,
    judge(cmd: PassCommand, ctx: PassJudgeContext = {}): PassJudgement | null {
      const reach = cmd.whole ? 'whole' : 'segment'
      const matched = applicable.filter((e) => (cmd.url || (e.reach ?? 'segment') === reach) && matchEntry(e, cmd, who, ctx))
      if (!matched.length) return null
      let best = matched[0]
      for (const e of matched) if (EFFECT_RANK[e.effect] > EFFECT_RANK[best.effect]) best = e
      // `matched` is already in representative order → first entry of the winning effect.
      const entry = matched.find((e) => e.effect === best.effect) as PassEntry
      return { effect: entry.effect, entry, matched }
    },
  }
}

/** Combine judgements (e.g. a segment's raw and wrapper-stripped text): strongest effect wins. */
export function strongest(...js: Array<PassJudgement | null | undefined>): PassJudgement | null {
  let out: PassJudgement | null = null
  for (const j of js) if (j && (!out || EFFECT_RANK[j.effect] > EFFECT_RANK[out.effect])) out = j
  return out
}
