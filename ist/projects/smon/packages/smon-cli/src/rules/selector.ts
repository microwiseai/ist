/**
 * Scoped rule model (design: architecture/scoped-rules-design-2026-10-01.md §1).
 *
 * A rule = { selector, effect: allow|deny, match, source }. The selector decides
 * WHICH watched sessions the rule applies to; specificity never changes a
 * verdict (deny > allow regardless), it only orders listings / picks the
 * representative rule.
 *
 * Pure module: no I/O.
 */
import { normalizeSessionName } from '@ist/smon-core'

export type Selector =
  | { kind: 'all' }
  | { kind: 'profile'; name: string }
  | { kind: 'session'; name: string } // exact name or glob containing '*'
  | { kind: 'workers-of'; manager: string }

export type Match =
  | { regex: string }
  | { glob: string }
  | { matcher: 'own-worker-approve' }

export type Effect = 'allow' | 'deny'

export type RuleSourceType = 'smon' | 'legacy' | 'skit' | 'user-config' | 'builtin-safe' | 'builtin-forbidden'

export interface Rule {
  id: string
  selector: Selector
  effect: Effect
  match: Match
  source: { type: RuleSourceType; kits?: { name: string; version: string }[] }
  createdBy?: string
  createdAt?: string
  note?: string
}

/** Resolved facts about a watched session (§2). Absent value ⇒ selectors needing it do not apply. */
export interface SessionContext {
  name: string
  manager?: string
  profile?: string
}

export const KNOWN_MATCHERS = ['own-worker-approve'] as const

const NAME_RE = /^[A-Za-z0-9._-]+$/
const GLOB_RE = /^[A-Za-z0-9._*-]+$/

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string }

/**
 * Parse `all | profile=<p> | session=<name|glob> | workers-of=<M>`.
 * `session=*` is normalised to `all` (same write permission as `all`).
 */
export function parseSelector(input: string): ParseResult<Selector> {
  const s = (input ?? '').trim()
  if (s === 'all') return { ok: true, value: { kind: 'all' } }
  const eq = s.indexOf('=')
  if (eq <= 0) return { ok: false, error: `invalid selector '${s}' (expected all | profile=<p> | session=<name|glob> | workers-of=<manager>)` }
  const key = s.slice(0, eq)
  const val = s.slice(eq + 1).trim()
  if (!val) return { ok: false, error: `selector '${key}=' needs a value` }
  switch (key) {
    case 'profile':
      if (!NAME_RE.test(val)) return { ok: false, error: `invalid profile name '${val}'` }
      return { ok: true, value: { kind: 'profile', name: val } }
    case 'workers-of':
      if (!NAME_RE.test(val)) return { ok: false, error: `invalid manager session name '${val}'` }
      return { ok: true, value: { kind: 'workers-of', manager: stripIstPrefix(val) } }
    case 'session': {
      if (!GLOB_RE.test(val)) return { ok: false, error: `invalid session name/glob '${val}' (letters, digits, . _ - and *)` }
      if (/^\*+$/.test(val)) return { ok: true, value: { kind: 'all' } }
      return { ok: true, value: { kind: 'session', name: stripIstPrefix(val) } }
    }
    default:
      return { ok: false, error: `unknown selector kind '${key}' (expected all | profile | session | workers-of)` }
  }
}

/** Canonical session name (smon-core normalizer: ist--/logsession- prefix, =…: tmux targets). */
function stripIstPrefix(n: string): string {
  return normalizeSessionName(n)
}

export function formatSelector(sel: Selector): string {
  switch (sel.kind) {
    case 'all': return 'all'
    case 'profile': return `profile=${sel.name}`
    case 'session': return `session=${sel.name}`
    case 'workers-of': return `workers-of=${sel.manager}`
  }
}

export function isSessionGlob(sel: Selector): boolean {
  return sel.kind === 'session' && sel.name.includes('*')
}

/** 1 = most specific … 5 = all. */
export function specificity(sel: Selector): number {
  switch (sel.kind) {
    case 'session': return sel.name.includes('*') ? 2 : 1
    case 'workers-of': return 3
    case 'profile': return 4
    case 'all': return 5
  }
}

export function sessionGlobToRegExp(glob: string): RegExp {
  const body = glob.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')
  return new RegExp(`^${body}$`)
}

/** Does `sel` apply to the session described by `ctx`? (§1.2) */
export function selectorApplies(sel: Selector, ctx: SessionContext): boolean {
  const name = stripIstPrefix(ctx.name)
  switch (sel.kind) {
    case 'all': return true
    case 'session': return sel.name.includes('*') ? sessionGlobToRegExp(sel.name).test(name) : sel.name === name
    case 'workers-of': return !!ctx.manager && ctx.manager === sel.manager
    case 'profile': return !!ctx.profile && ctx.profile === sel.name
  }
}

export function selectorEquals(a: Selector, b: Selector): boolean {
  return formatSelector(a) === formatSelector(b)
}

export function formatMatch(m: Match): string {
  if ('regex' in m) return m.regex
  if ('glob' in m) return m.glob
  return `@${m.matcher}`
}

export function matchEquals(a: Match, b: Match): boolean {
  const kind = (m: Match) => ('regex' in m ? 'regex' : 'glob' in m ? 'glob' : 'matcher')
  return kind(a) === kind(b) && formatMatch(a) === formatMatch(b)
}

/** Validate a Match (regex compiles with the gate's 'i' flag; matcher is known). */
export function validateMatch(m: unknown): ParseResult<Match> {
  if (!m || typeof m !== 'object') return { ok: false, error: 'match must be an object' }
  const o = m as Record<string, unknown>
  if (typeof o.regex === 'string') {
    try { new RegExp(o.regex, 'i') } catch { return { ok: false, error: `invalid regex '${o.regex}'` } }
    return { ok: true, value: { regex: o.regex } }
  }
  if (typeof o.glob === 'string' && o.glob.trim()) return { ok: true, value: { glob: o.glob } }
  if (typeof o.matcher === 'string') {
    if ((KNOWN_MATCHERS as readonly string[]).includes(o.matcher)) return { ok: true, value: { matcher: o.matcher as 'own-worker-approve' } }
    return { ok: false, error: `unknown matcher '${o.matcher}'` }
  }
  return { ok: false, error: 'match needs regex | glob | matcher' }
}

/** Validate a selector object read from disk. */
export function validateSelector(v: unknown): ParseResult<Selector> {
  if (!v || typeof v !== 'object') return { ok: false, error: 'selector must be an object' }
  const o = v as Record<string, unknown>
  switch (o.kind) {
    case 'all': return { ok: true, value: { kind: 'all' } }
    case 'profile': return typeof o.name === 'string' ? parseSelector(`profile=${o.name}`) : { ok: false, error: 'profile selector needs name' }
    case 'session': return typeof o.name === 'string' ? parseSelector(`session=${o.name}`) : { ok: false, error: 'session selector needs name' }
    case 'workers-of': return typeof o.manager === 'string' ? parseSelector(`workers-of=${o.manager}`) : { ok: false, error: 'workers-of selector needs manager' }
    default: return { ok: false, error: `unknown selector kind '${String(o.kind)}'` }
  }
}

/** Rules whose selector applies to ctx, most specific first (stable). */
export function applicableRules<R extends Pick<Rule, 'selector'>>(rules: R[], ctx: SessionContext): R[] {
  return sortBySpecificity(rules.filter((r) => selectorApplies(r.selector, ctx)))
}

export function sortBySpecificity<R extends Pick<Rule, 'selector'>>(rules: R[]): R[] {
  return rules
    .map((r, i) => ({ r, i }))
    .sort((a, b) => specificity(a.r.selector) - specificity(b.r.selector) || a.i - b.i)
    .map((x) => x.r)
}
