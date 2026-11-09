/**
 * Rule store — ~/.ist/smon/allow-patterns.json (same path as v1).
 *
 *   v1: { "patterns": string[] }                       (every pattern = all/allow)
 *   v2: { "schemaVersion": 2, "rules": Rule[], "patterns": string[] }
 *       `patterns` mirrors the `all`+allow regex rules so an older smon that only
 *       reads `patterns` keeps working (it can only get narrower: fail-closed).
 *
 * Reading never rewrites the file; v1 → v2 happens on the first write.
 * Corrupt JSON / unknown schemaVersion ⇒ `error` set, no rules, writes refused
 * (never overwrite data we could not read). Individually invalid v2 rules are
 * dropped (reported in `invalid`).
 */
import { createHash, randomBytes } from 'crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import {
  type Effect,
  type Match,
  type Rule,
  type Selector,
  matchEquals,
  selectorEquals,
  validateMatch,
  validateSelector,
} from './selector.js'

export const RULES_SCHEMA_VERSION = 2

export interface RuleFile {
  path: string
  /** 0 = file absent, 1 = legacy patterns-only file, 2 = current. */
  schemaVersion: 0 | 1 | 2
  rules: Rule[]
  invalid: { index: number; error: string }[]
  /** Set when the file exists but could not be used at all. */
  error?: string
}

export function ruleFilePath(home: string = homedir()): string {
  return join(home, '.ist', 'smon', 'allow-patterns.json')
}

export function legacyRuleId(pattern: string): string {
  return 'r_' + createHash('sha256').update(`legacy\0${pattern}`).digest('hex').slice(0, 8)
}

export function newRuleId(taken: Iterable<string> = []): string {
  const used = new Set(taken)
  for (;;) {
    const id = 'r_' + randomBytes(4).toString('hex')
    if (!used.has(id)) return id
  }
}

function legacyRules(patterns: unknown[]): Rule[] {
  const out: Rule[] = []
  const seen = new Set<string>()
  for (const p of patterns) {
    if (typeof p !== 'string' || seen.has(p)) continue
    seen.add(p)
    try { new RegExp(p, 'i') } catch { continue }
    out.push({ id: legacyRuleId(p), selector: { kind: 'all' }, effect: 'allow', match: { regex: p }, source: { type: 'legacy' } })
  }
  return out
}

function validateRule(raw: unknown): { ok: true; rule: Rule } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'rule must be an object' }
  const o = raw as Record<string, unknown>
  if (typeof o.id !== 'string' || !/^[A-Za-z0-9_:.*@/ -]+$/.test(o.id)) return { ok: false, error: 'missing/invalid id' }
  if (o.effect !== 'allow' && o.effect !== 'deny') return { ok: false, error: `invalid effect '${String(o.effect)}'` }
  const sel = validateSelector(o.selector)
  if (!sel.ok) return { ok: false, error: sel.error }
  const m = validateMatch(o.match)
  if (!m.ok) return { ok: false, error: m.error }
  const src = o.source as Record<string, unknown> | undefined
  const srcType = typeof src?.type === 'string' ? src.type : 'smon'
  const rule: Rule = {
    id: o.id,
    selector: sel.value,
    effect: o.effect,
    match: m.value,
    source: { type: srcType as Rule['source']['type'] },
  }
  if (typeof o.createdBy === 'string') rule.createdBy = o.createdBy
  if (typeof o.createdAt === 'string') rule.createdAt = o.createdAt
  if (typeof o.note === 'string') rule.note = o.note
  return { ok: true, rule }
}

export function loadRuleFile(home: string = homedir()): RuleFile {
  const path = ruleFilePath(home)
  if (!existsSync(path)) return { path, schemaVersion: 0, rules: [], invalid: [] }
  let data: any
  try {
    data = JSON.parse(readFileSync(path, 'utf-8'))
  } catch (e) {
    return { path, schemaVersion: 0, rules: [], invalid: [], error: `unreadable rule file (${e instanceof Error ? e.message : String(e)})` }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { path, schemaVersion: 0, rules: [], invalid: [], error: 'rule file is not a JSON object' }
  }
  if (data.schemaVersion === undefined) {
    return { path, schemaVersion: 1, rules: legacyRules(Array.isArray(data.patterns) ? data.patterns : []), invalid: [] }
  }
  if (data.schemaVersion !== RULES_SCHEMA_VERSION) {
    return { path, schemaVersion: 0, rules: [], invalid: [], error: `unsupported schemaVersion ${String(data.schemaVersion)} (this smon reads ${RULES_SCHEMA_VERSION})` }
  }
  const rules: Rule[] = []
  const invalid: RuleFile['invalid'] = []
  const ids = new Set<string>()
  const list: unknown[] = Array.isArray(data.rules) ? data.rules : []
  list.forEach((raw, index) => {
    const v = validateRule(raw)
    if (!v.ok) { invalid.push({ index, error: v.error }); return }
    if (ids.has(v.rule.id)) { invalid.push({ index, error: `duplicate id ${v.rule.id}` }); return }
    ids.add(v.rule.id)
    rules.push(v.rule)
  })
  return { path, schemaVersion: 2, rules, invalid }
}

/** Regex sources of `all`-selector allow rules (= the v1 `patterns` view). */
export function allAllowRegexes(rules: Rule[]): string[] {
  const out: string[] = []
  for (const r of rules) {
    if (r.effect === 'allow' && r.selector.kind === 'all' && 'regex' in r.match && !out.includes(r.match.regex)) out.push(r.match.regex)
  }
  return out
}

export function saveRules(rules: Rule[], home: string = homedir()): void {
  const path = ruleFilePath(home)
  mkdirSync(join(home, '.ist', 'smon'), { recursive: true })
  const body = { schemaVersion: RULES_SCHEMA_VERSION, rules, patterns: allAllowRegexes(rules) }
  const tmp = `${path}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify(body, null, 2))
  renameSync(tmp, path)
}

/** Same selector + same match. */
export function findSameTarget(rules: Rule[], selector: Selector, match: Match): Rule[] {
  return rules.filter((r) => selectorEquals(r.selector, selector) && matchEquals(r.match, match))
}

export type AddOutcome =
  | { kind: 'added'; rule: Rule; rules: Rule[] }
  | { kind: 'exists'; rule: Rule }
  | { kind: 'conflict'; rule: Rule }

/** Pure: add a rule unless an identical one exists or the opposite effect is stored for the same target (§1.4 c). */
export function addRule(
  rules: Rule[],
  input: { selector: Selector; effect: Effect; match: Match; createdBy?: string; note?: string; now?: Date },
): AddOutcome {
  const same = findSameTarget(rules, input.selector, input.match)
  const dup = same.find((r) => r.effect === input.effect)
  if (dup) return { kind: 'exists', rule: dup }
  const opp = same.find((r) => r.effect !== input.effect)
  if (opp) return { kind: 'conflict', rule: opp }
  const rule: Rule = {
    id: newRuleId(rules.map((r) => r.id)),
    selector: input.selector,
    effect: input.effect,
    match: input.match,
    source: { type: 'smon' },
    createdAt: (input.now ?? new Date()).toISOString(),
  }
  if (input.createdBy) rule.createdBy = input.createdBy
  if (input.note) rule.note = input.note
  return { kind: 'added', rule, rules: [...rules, rule] }
}
