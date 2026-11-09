/**
 * passbook model — scopes, matches, effects (passbook-design §1, §2).
 *
 *   scope : fleet | profile:<p> | session:<name|glob> | crew:<manager>
 *   effect: pass | hold | block            (strength: block > hold > pass)
 *   match : re:<regex> | cmd:<program>[ <subcmd>] | script:<abs path>[#sha256]
 *           | url:<http(s) URL prefix> | domain:<host | *.host | *>  (fetch requests only)
 *           | tool:websearch                                      (web search requests only; the only web search match)
 *
 * Pure module: no I/O. The verdict engine (which entry wins for a command) is
 * smon-approval's passbook.ts; this module only parses, formats and decides
 * which entries APPLY to a session.
 */
import { normalizeSessionName } from '@ist/smon-core'

export type PassEffect = 'pass' | 'hold' | 'block'
export const PASS_EFFECTS: readonly PassEffect[] = ['pass', 'hold', 'block']

export type PassScope =
  | { kind: 'fleet' }
  | { kind: 'profile'; name: string }
  | { kind: 'session'; glob: string } // exact name or glob containing '*'
  | { kind: 'crew'; manager: string }

export type PassMatch =
  | { re: string }
  | { cmd: string }
  | { script: string; sha256?: string }
  /** Fetch only: URL prefix on a path boundary (http/https, no credentials). smon-approval >= 0.6.10. */
  | { url: string }
  /** Fetch only: exact host, or `*.host` = any subdomain (apex excluded). smon-approval >= 0.6.10. */
  | { domain: string }
  /** Web search only: any query (`tool:websearch`) — the ONLY form that matches a web search. smon-approval >= 0.8.0. */
  | { tool: 'websearch' }

export type PassReach = 'segment' | 'whole'

export interface PassEntry {
  id: string
  scope: PassScope
  effect: PassEffect
  match: PassMatch
  reach?: PassReach
  note?: string
  /** Writer: 'owner' or the manager session name. */
  by: string
  at: string
  from?: string | null
}

/** Resolved facts about one session (name / isesh profile / manager). */
export interface SessionIdentity {
  name: string
  profile?: string
  manager?: string
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string }

const NAME_RE = /^[A-Za-z0-9._-]+$/
const GLOB_RE = /^[A-Za-z0-9._*-]+$/
const SCOPE_FORMS = 'fleet | profile:<p> | session:<name|glob> | crew:<manager>'
const MATCH_FORMS = "re:<regex> | cmd:<program>[ <subcommand>] | script:</abs/path>[#sha256] | url:<http(s) URL> | domain:<host|*.host|*> | tool:websearch"

/** Same host rule as smon-approval's passbook (DOMAIN_RE). */
const DOMAIN_RE = /^(\*\.)?[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/

/** An http(s) URL without credentials, or null (same rule as smon-approval parseHttpUrl). Pure. */
export function parseHttpUrl(text: string): URL | null {
  let u: URL
  try { u = new URL(String(text ?? '').trim()) } catch { return null }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  if (u.username || u.password) return null
  return u
}

/** url / domain entries apply to fetch requests only. */
export function isFetchMatch(m: PassMatch): m is { url: string } | { domain: string } {
  return 'url' in m || 'domain' in m
}

/** `tool:` entries apply to tool requests (web search) only. */
export function isToolMatch(m: PassMatch): m is { tool: 'websearch' } {
  return 'tool' in m
}

/** Tools a `tool:` match may name. */
export const PASS_TOOLS = ['websearch'] as const

/**
 * The request kinds an entry can apply to: url/domain → fetch, tool → websearch,
 * re/cmd/script → bash. Contract r2: re: never tests a web search query. Pure.
 */
export type RequestKind = 'bash' | 'fetch' | 'websearch'
export function matchAppliesTo(m: PassMatch, kind: RequestKind): boolean {
  if (isFetchMatch(m)) return kind === 'fetch'
  if (isToolMatch(m)) return kind === 'websearch'
  return kind === 'bash'
}

/**
 * Wildcards that pass a whole request class for every session in reach
 * (`domain:*` = any public host, `tool:websearch` = any query): only on an
 * explicit narrow scope (session / crew) unless forced. Pure.
 */
export function isWildcardMatch(m: PassMatch): boolean {
  return ('domain' in m && m.domain === '*') || isToolMatch(m)
}

/** fleet / profile scopes reach sessions across crews — "global" for the wildcard guard. */
export function isGlobalReachScope(s: PassScope): boolean {
  return s.kind === 'fleet' || s.kind === 'profile'
}

const norm = (n: string) => normalizeSessionName(n)

// ─── scope ──────────────────────────────────────────────────────────────────

/** Parse a scope. `session:*` (only stars) is the same as `fleet`. */
export function parseScope(input: string): Parsed<PassScope> {
  const s = String(input ?? '').trim()
  if (s === 'fleet') return { ok: true, value: { kind: 'fleet' } }
  const c = s.indexOf(':')
  if (c <= 0) return { ok: false, error: `invalid scope '${s}' (expected ${SCOPE_FORMS})` }
  const key = s.slice(0, c)
  const val = s.slice(c + 1).trim()
  if (!val) return { ok: false, error: `scope '${key}:' needs a value` }
  switch (key) {
    case 'profile':
      if (!NAME_RE.test(val)) return { ok: false, error: `invalid profile name '${val}'` }
      return { ok: true, value: { kind: 'profile', name: val } }
    case 'crew':
      if (!NAME_RE.test(val)) return { ok: false, error: `invalid manager session name '${val}'` }
      return { ok: true, value: { kind: 'crew', manager: norm(val) } }
    case 'session':
      if (!GLOB_RE.test(val)) return { ok: false, error: `invalid session name/glob '${val}' (letters, digits, . _ - and *)` }
      if (/^\*+$/.test(val)) return { ok: true, value: { kind: 'fleet' } }
      return { ok: true, value: { kind: 'session', glob: norm(val) } }
    default:
      return { ok: false, error: `unknown scope kind '${key}' (expected ${SCOPE_FORMS})` }
  }
}

export function formatScope(s: PassScope): string {
  switch (s.kind) {
    case 'fleet': return 'fleet'
    case 'profile': return `profile:${s.name}`
    case 'session': return `session:${s.glob}`
    case 'crew': return `crew:${s.manager}`
  }
}

export function isGlobScope(s: PassScope): boolean {
  return s.kind === 'session' && s.glob.includes('*')
}

/** Design §2.2: session exact 4, session glob 3, crew/profile 2, fleet 1 (higher = narrower). */
export function scopeSpecificity(s: PassScope): number {
  switch (s.kind) {
    case 'session': return s.glob.includes('*') ? 3 : 4
    case 'crew':
    case 'profile': return 2
    case 'fleet': return 1
  }
}

function globToRegExp(glob: string): RegExp {
  const body = glob.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')
  return new RegExp(`^${body}$`)
}

/**
 * Does scope `s` apply to session `who`? crew:M applies to sessions whose
 * manager is M — never to M itself (use session:M for that).
 */
export function scopeApplies(s: PassScope, who: SessionIdentity): boolean {
  const name = norm(who.name)
  switch (s.kind) {
    case 'fleet': return true
    case 'session': return s.glob.includes('*') ? globToRegExp(s.glob).test(name) : s.glob === name
    case 'crew': return !!who.manager && norm(who.manager) === s.manager && name !== s.manager
    case 'profile': return !!who.profile && who.profile === s.name
  }
}

// ─── match ──────────────────────────────────────────────────────────────────

/** Tool-call syntax of other CLIs, e.g. `Read(*)` / `X(git:*)` — never a passbook match. */
const TOOL_CALL_RE = /^[A-Z][A-Za-z]*\(.*\)$/
const SHA256_RE = /^[0-9a-f]{64}$/

/** Parse `re:` / `cmd:` / `script:` text. Regexes are case-sensitive (design §2.1). */
export function parseMatch(input: string): Parsed<PassMatch> {
  const s = String(input ?? '')
  if (TOOL_CALL_RE.test(s.trim())) {
    const hint = /^WebSearch\(/.test(s.trim()) ? " — web searches are matched only by 'tool:websearch' (any query)" : ''
    return { ok: false, error: `'${s}' is another tool's call syntax, not a passbook match (expected ${MATCH_FORMS})${hint}` }
  }
  const c = s.indexOf(':')
  const key = c > 0 ? s.slice(0, c) : ''
  const val = c > 0 ? s.slice(c + 1) : ''
  switch (key) {
    case 're':
      if (!val) return { ok: false, error: "'re:' needs a regex" }
      try { new RegExp(val) } catch { return { ok: false, error: `invalid regex '${val}'` } }
      return { ok: true, value: { re: val } }
    case 'cmd': {
      const words = val.trim().split(/\s+/).filter(Boolean)
      if (words.length === 0) return { ok: false, error: "'cmd:' needs a program name" }
      if (words.length > 2) return { ok: false, error: `'cmd:' takes a program and at most one subcommand (got '${val.trim()}')` }
      if (words.some((w) => /[;&|<>$`'"\\(){}]/.test(w))) return { ok: false, error: `'cmd:' takes plain words, not shell syntax (got '${val.trim()}')` }
      return { ok: true, value: { cmd: words.join(' ') } }
    }
    case 'script': {
      const hash = val.indexOf('#')
      const path = (hash >= 0 ? val.slice(0, hash) : val).trim()
      const sha = hash >= 0 ? val.slice(hash + 1).trim().toLowerCase() : undefined
      if (!path.startsWith('/')) return { ok: false, error: `'script:' needs an absolute path (got '${path}')` }
      if (sha !== undefined && !SHA256_RE.test(sha)) return { ok: false, error: `'script:' hash must be 64 hex chars (sha256)` }
      return { ok: true, value: sha ? { script: path, sha256: sha } : { script: path } }
    }
    case 'url': {
      const raw = val.trim()
      if (!raw) return { ok: false, error: "'url:' needs an http(s) URL" }
      if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:/i.test(raw)) return { ok: false, error: `'url:' takes http(s) URLs only (got '${raw}')` }
      const u = parseHttpUrl(raw)
      if (!u) return { ok: false, error: `'url:' needs an http(s) URL without credentials (got '${raw}')` }
      // Stored normalized (what the gate compares: URL.href).
      return { ok: true, value: { url: u.href } }
    }
    case 'domain': {
      const d = val.trim().toLowerCase()
      // `*` = any PUBLIC http(s) host on port 80/443 (smon-approval guards private/local hosts)
      if (d === '*') return { ok: true, value: { domain: '*' } }
      if (!DOMAIN_RE.test(d)) return { ok: false, error: `'domain:' needs a host name like example.com, *.example.com or * (got '${val.trim()}')` }
      return { ok: true, value: { domain: d } }
    }
    case 'tool': {
      const t = val.trim().toLowerCase()
      if (!(PASS_TOOLS as readonly string[]).includes(t)) return { ok: false, error: `'tool:' names one of: ${PASS_TOOLS.join(', ')} (got '${val.trim()}')` }
      return { ok: true, value: { tool: t as 'websearch' } }
    }
    default:
      return { ok: false, error: `invalid match '${s}' (expected ${MATCH_FORMS})` }
  }
}

export function formatMatch(m: PassMatch): string {
  if ('re' in m) return `re:${m.re}`
  if ('cmd' in m) return `cmd:${m.cmd}`
  if ('url' in m) return `url:${m.url}`
  if ('domain' in m) return `domain:${m.domain}`
  if ('tool' in m) return `tool:${m.tool}`
  return m.sha256 ? `script:${m.script}#${m.sha256}` : `script:${m.script}`
}

export function matchEquals(a: PassMatch, b: PassMatch): boolean {
  return formatMatch(a) === formatMatch(b)
}

/** Validate a match object read from disk. */
export function validateMatchObject(v: unknown): Parsed<PassMatch> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'match must be an object' }
  const o = v as Record<string, unknown>
  if (typeof o.re === 'string') return parseMatch(`re:${o.re}`)
  if (typeof o.cmd === 'string') return parseMatch(`cmd:${o.cmd}`)
  if (typeof o.script === 'string') {
    return parseMatch(typeof o.sha256 === 'string' ? `script:${o.script}#${o.sha256}` : `script:${o.script}`)
  }
  if (typeof o.url === 'string') return parseMatch(`url:${o.url}`)
  if (typeof o.domain === 'string') return parseMatch(`domain:${o.domain}`)
  if (typeof o.tool === 'string') return parseMatch(`tool:${o.tool}`)
  return { ok: false, error: 'match needs re | cmd | script | url | domain | tool' }
}

// ─── effect ─────────────────────────────────────────────────────────────────

export function effectStrength(e: PassEffect): number {
  return e === 'block' ? 3 : e === 'hold' ? 2 : 1
}

/** Strongest effect first, then narrowest scope, then newest (design §2.2 ordering). */
export function sortForDisplay<E extends Pick<PassEntry, 'effect' | 'scope' | 'at'>>(entries: E[]): E[] {
  return entries
    .map((e, i) => ({ e, i }))
    .sort((a, b) =>
      effectStrength(b.e.effect) - effectStrength(a.e.effect) ||
      scopeSpecificity(b.e.scope) - scopeSpecificity(a.e.scope) ||
      String(b.e.at).localeCompare(String(a.e.at)) ||
      a.i - b.i)
    .map((x) => x.e)
}

export function applicableEntries<E extends Pick<PassEntry, 'scope' | 'effect' | 'at'>>(entries: E[], who: SessionIdentity): E[] {
  return sortForDisplay(entries.filter((e) => scopeApplies(e.scope, who)))
}
