/**
 * Migration planner: allow-patterns.json (v1 patterns / v2 rules) and sbot
 * config overrides → passbook entries (passbook-design §8). Pure: no I/O.
 *
 * Per pattern:
 *   1. not a string / bad regex                → excluded (invalid)
 *   2. other-CLI tool syntax, e.g. `Bash(ls:*)` → excluded (dead: never matched)
 *   3. `^word<b>` / `^word sub<b>` / `^(w1|w2)<b>` (b = space, \s, \s+, \b, ( |$))
 *                                               → cmd:<word>[ <sub>] (one per alternative)
 *   4. anything else                            → re:<pattern> (case-sensitive now)
 * Then, per scope + effect:
 *   - exact duplicates merge
 *   - a re: covered by a cmd: entry (same leading program, then a space / \s / \b)
 *     or by a plain literal-prefix re: (`^npx vitest run` ⊂ `^npx vitest`) merges
 *   - a re: whose single (a|b) group is a subset of another's with the same
 *     prefix and suffix merges
 *   - nothing merges INTO a flagged (wide) entry: if the owner later narrows
 *     the wide one, the specific ones are still there
 * Wide entries stay `pass` (manager decision) but are flagged:
 *   hold recommended — runs-arbitrary-code, writes-files, repo-write, path-prefix, unanchored
 *   review only      — context-only (cd), no-boundary
 */
import { formatMatch, formatScope, parseMatch, type PassEffect, type PassEntry, type PassMatch, type PassScope } from './model.js'

export type ReviewFlag =
  | 'runs-arbitrary-code' | 'writes-files' | 'repo-write' | 'path-prefix' | 'unanchored'
  | 'context-only' | 'no-boundary'

export const FLAG_TEXT: Record<ReviewFlag, string> = {
  'runs-arbitrary-code': 'runs arbitrary code (interpreter / package runner)',
  'writes-files': 'creates / overwrites / moves / deletes files with any arguments',
  'repo-write': 'changes git history or discards / moves files in the repository',
  'path-prefix': 'path prefix — any program under it passes',
  unanchored: 'unanchored — matches anywhere in a command, also inside other commands',
  'context-only': 'cd only sets context — it never decides anything',
  'no-boundary': 'no word boundary — also matches longer program names',
}

/**
 * Flags that make an entry a HOLD candidate (owner direction 2026-10-09): it
 * passes arbitrary code execution, file writes, repository changes or a whole
 * path. Migration keeps such entries as `pass` (nothing changes until the owner
 * decides); the report lists them under "Hold recommended" with the reasons.
 */
export const HOLD_FLAGS: readonly ReviewFlag[] = ['runs-arbitrary-code', 'writes-files', 'repo-write', 'path-prefix', 'unanchored']

export function holdRecommended(flags: readonly ReviewFlag[]): boolean {
  return flags.some((f) => HOLD_FLAGS.includes(f))
}

export interface MigrationSource {
  /** e.g. 'allow-patterns' | 'sbot-config' */
  name: string
  scope: PassScope
  effect: PassEffect
  pattern: unknown
  by?: string
  at?: string
  note?: string
  /** Where in the source (for the report), e.g. `patterns[12]`. */
  where: string
}

export interface PlannedEntry {
  scope: PassScope
  effect: PassEffect
  match: PassMatch
  by: string
  at: string
  from: string
  note?: string
  flags: ReviewFlag[]
  /** Original patterns this entry stands for (incl. merged ones). */
  origins: string[]
}

export interface ReportItem { where: string; pattern: string; reason: string }

export interface MigrationPlan {
  entries: PlannedEntry[]
  converted: { where: string; pattern: string; to: string[] }[]
  merged: (ReportItem & { into: string })[]
  dead: ReportItem[]
  invalid: ReportItem[]
  unsupported: ReportItem[]
  /** Planned entries already in the passbook (same scope + match + effect). */
  present: string[]
  /** Planned entries whose scope + match exist with another effect (skipped). */
  conflicts: string[]
  sourceCounts: Record<string, number>
}

const TOOL_CALL_RE = /^[A-Z][A-Za-z]*\(.*\)$/
const WORD = '[A-Za-z0-9_-]+'
const BOUND = '(?: |\\\\s\\+?|\\\\b|\\( \\|\\$\\)|\\(\\\\s\\|\\$\\))'
const SINGLE_RE = new RegExp(`^\\^(${WORD})(?: (${WORD}))?${BOUND}$`)
const ALT_RE = new RegExp(`^\\^\\((${WORD}(?:\\|${WORD})+)\\)${BOUND}$`)
const LEAD_RE = new RegExp(`^\\^(?:\\((${WORD}(?:\\|${WORD})*)\\)|(${WORD}))(.*)$`)
const INTERPRETERS = new Set(['python', 'python3', 'node', 'deno', 'bun', 'perl', 'ruby', 'bash', 'sh', 'zsh'])
const RUNNERS = new Set(['npx', 'npm', 'pnpm', 'yarn', 'pip', 'pip3', 'codex', 'eval', 'exec'])
const WRITERS = new Set(['mkdir', 'touch', 'cp', 'mv', 'ln', 'rm', 'rmdir', 'tee', 'dd', 'install', 'chmod', 'chown', 'truncate', 'rsync'])
const GIT_WRITE = ['commit', 'push', 'reset', 'rebase', 'merge', 'rm', 'mv', 'clean', 'restore', 'checkout', 'stash', 'tag', 'cherry-pick', 'revert']
// A sub-command anchored at the end (`tag$`, `tag ?$`) takes no arguments → read-only listing.
const GIT_WRITE_RE = new RegExp(`(^|[^A-Za-z0-9_-])(${GIT_WRITE.join('|')})(?![A-Za-z0-9_-]| ?\\??\\$)`)

/** Leading program alternatives of `^word…` / `^(a|b)…`, and what follows. */
function leading(re: string): { words: string[]; rest: string } | null {
  const m = LEAD_RE.exec(re)
  if (!m) return null
  return { words: (m[1] ?? m[2]).split('|'), rest: m[3] }
}

const startsWithBoundary = (rest: string) => /^( |\\s|\\b|\$$|\( \|\$\)|\(\\s\|\$\))/.test(rest)
const isPlainLiteral = (s: string) => !/[\\^$.|?*+()[\]{}]/.test(s)

export function reviewFlags(m: PassMatch): ReviewFlag[] {
  const flags = new Set<ReviewFlag>()
  if ('cmd' in m) {
    const [prog, sub] = m.cmd.split(' ')
    if (INTERPRETERS.has(prog) || (RUNNERS.has(prog) && !sub)) flags.add('runs-arbitrary-code')
    if (WRITERS.has(prog)) flags.add('writes-files')
    if (prog === 'git' && (!sub || GIT_WRITE.includes(sub))) flags.add('repo-write')
    if (prog === 'cd') flags.add('context-only')
  } else if ('re' in m) {
    const re = m.re
    if (!re.startsWith('^')) flags.add('unanchored')
    if (re.startsWith('^/')) flags.add('path-prefix')
    if (/(^|[^A-Za-z0-9_])(python3?|node|deno|bun|perl|ruby)(?![A-Za-z0-9_])/.test(re)) flags.add('runs-arbitrary-code')
    const lead = leading(re)
    if (lead) {
      if (lead.words.includes('cd')) flags.add('context-only')
      const programOnly = /^( |\\s\+?|\\b)?$/.test(lead.rest)
      if (programOnly && lead.words.some((w) => RUNNERS.has(w) || INTERPRETERS.has(w))) flags.add('runs-arbitrary-code')
      if (programOnly && lead.words.some((w) => WRITERS.has(w))) flags.add('writes-files')
      if (lead.words.includes('git') && GIT_WRITE_RE.test(lead.rest)) flags.add('repo-write')
      if (lead.rest === '' && lead.words.length === 1) flags.add('no-boundary')
    }
  }
  return [...flags]
}

type Classified =
  | { kind: 'dead' | 'invalid'; reason: string }
  | { kind: 'entry'; matches: PassMatch[]; converted: boolean }

export function classifyPattern(p: unknown): Classified {
  if (typeof p !== 'string' || p === '') return { kind: 'invalid', reason: 'not a non-empty string' }
  if (TOOL_CALL_RE.test(p.trim())) return { kind: 'dead', reason: 'other-CLI tool syntax (e.g. Bash(x:*)) — never matched by smon' }
  try { new RegExp(p) } catch { return { kind: 'invalid', reason: 'invalid regex' } }
  const one = SINGLE_RE.exec(p)
  if (one) return { kind: 'entry', matches: [{ cmd: one[2] ? `${one[1]} ${one[2]}` : one[1] }], converted: true }
  const alt = ALT_RE.exec(p)
  if (alt) return { kind: 'entry', matches: [...new Set(alt[1].split('|'))].map((w) => ({ cmd: w })), converted: true }
  return { kind: 'entry', matches: [{ re: p }], converted: false }
}

/** Is regex `a` covered by entry `b` (same scope + effect assumed)? */
function coveredBy(a: string, b: PassMatch): boolean {
  if ('cmd' in b) {
    if (b.cmd.includes(' ')) return false
    const lead = leading(a)
    return !!lead && lead.words.every((w) => w === b.cmd) && startsWithBoundary(lead.rest)
  }
  if (!('re' in b) || a === b.re) return false
  // literal prefix: b = ^<literal>, a = ^<literal>…, a has no top-level alternation
  if (b.re.startsWith('^') && isPlainLiteral(b.re.slice(1)) && a.startsWith(b.re) && !hasTopLevelBar(a)) return true
  // single alternation group subset with identical prefix/suffix
  const ga = /^([^()|]*)\(([^()]*)\)([^()|]*)$/.exec(a)
  const gb = /^([^()|]*)\(([^()]*)\)([^()|]*)$/.exec(b.re)
  if (ga && gb && ga[1] === gb[1] && ga[3] === gb[3]) {
    const sb = new Set(gb[2].split('|'))
    return ga[2].split('|').every((x) => sb.has(x))
  }
  return false
}

function hasTopLevelBar(re: string): boolean {
  let depth = 0
  for (let i = 0; i < re.length; i++) {
    const c = re[i]
    if (c === '\\') { i++; continue }
    if (c === '(') depth++
    else if (c === ')') depth--
    else if (c === '|' && depth === 0) return true
  }
  return false
}

const key = (scope: PassScope, effect: PassEffect, m: PassMatch) => `${formatScope(scope)}\u0000${effect}\u0000${formatMatch(m)}`

export function planMigration(sources: MigrationSource[], existing: PassEntry[], now: Date): MigrationPlan {
  const plan: MigrationPlan = { entries: [], converted: [], merged: [], dead: [], invalid: [], unsupported: [], present: [], conflicts: [], sourceCounts: {} }
  const byKey = new Map<string, PlannedEntry>()
  const pending: { src: MigrationSource; m: PassMatch }[] = []

  for (const src of sources) {
    plan.sourceCounts[src.name] = (plan.sourceCounts[src.name] ?? 0) + 1
    const pattern = typeof src.pattern === 'string' ? src.pattern : JSON.stringify(src.pattern)
    const c = classifyPattern(src.pattern)
    if (c.kind !== 'entry') {
      ;(c.kind === 'dead' ? plan.dead : plan.invalid).push({ where: src.where, pattern, reason: c.reason })
      continue
    }
    if (c.converted) plan.converted.push({ where: src.where, pattern, to: c.matches.map(formatMatch) })
    for (const m of c.matches) pending.push({ src, m })
  }

  // 1. exact duplicates (after conversion)
  for (const { src, m } of pending) {
    const k = key(src.scope, src.effect, m)
    const pattern = String(src.pattern)
    const hit = byKey.get(k)
    if (hit) {
      if (!hit.origins.includes(pattern)) hit.origins.push(pattern)
      plan.merged.push({ where: src.where, pattern, reason: 'duplicate', into: formatMatch(hit.match) })
      continue
    }
    const e: PlannedEntry = {
      scope: src.scope, effect: src.effect, match: m,
      by: src.by ?? 'owner', at: src.at ?? now.toISOString(),
      from: `migrated:${src.name}`, flags: reviewFlags(m), origins: [pattern],
    }
    if (src.note) e.note = src.note
    byKey.set(k, e)
  }

  // 2. containment (never into a flagged entry)
  const all = [...byKey.values()]
  for (const e of all) {
    const m = e.match
    // cmd:"a b" ⊂ cmd:"a"; a re: per coveredBy()
    const covers = (o: PassMatch): boolean =>
      're' in m ? coveredBy(m.re, o) : 'cmd' in m && 'cmd' in o && m.cmd.includes(' ') && m.cmd.split(' ')[0] === o.cmd
    const container = all.find((o) => o !== e && byKey.has(key(o.scope, o.effect, o.match)) &&
      formatScope(o.scope) === formatScope(e.scope) && o.effect === e.effect &&
      o.flags.length === 0 && covers(o.match))
    if (!container) continue
    byKey.delete(key(e.scope, e.effect, e.match))
    container.origins.push(...e.origins)
    plan.merged.push({ where: '-', pattern: formatMatch(m), reason: 'covered', into: formatMatch(container.match) })
  }

  // 3. against the existing passbook
  for (const e of byKey.values()) {
    const same = existing.filter((x) => formatScope(x.scope) === formatScope(e.scope) && formatMatch(x.match) === formatMatch(e.match))
    const label = `${formatScope(e.scope)} ${e.effect} ${formatMatch(e.match)}`
    if (same.some((x) => x.effect === e.effect)) { plan.present.push(label); continue }
    if (same.length > 0) { plan.conflicts.push(`${label} (stored as ${same[0].effect}, ${same[0].id})`); continue }
    plan.entries.push(e)
  }
  return plan
}

/** Notes stored on a migrated entry (shown by `smon pass list`). */
export function entryNote(e: PlannedEntry): string | undefined {
  const parts: string[] = []
  if (e.note) parts.push(e.note)
  if (holdRecommended(e.flags)) parts.push(`hold recommended: ${e.flags.filter((f) => HOLD_FLAGS.includes(f)).join(', ')}`)
  const other = e.flags.filter((f) => !HOLD_FLAGS.includes(f))
  if (other.length > 0) parts.push(`review: ${other.join(', ')}`)
  return parts.length ? parts.join(' — ') : undefined
}

// ─── sources ────────────────────────────────────────────────────────────────

const OLD_SELECTOR: Record<string, (v: Record<string, unknown>) => PassScope | null> = {
  all: () => ({ kind: 'fleet' }),
  profile: (v) => (typeof v.name === 'string' ? { kind: 'profile', name: v.name } : null),
  session: (v) => (typeof v.name === 'string' ? (/^\*+$/.test(v.name) ? { kind: 'fleet' } : { kind: 'session', glob: v.name }) : null),
  'workers-of': (v) => (typeof v.manager === 'string' ? { kind: 'crew', manager: v.manager } : null),
}

/**
 * Sources from a parsed allow-patterns.json. v1 → every pattern is fleet pass;
 * v2 → rules (selector → scope, allow → pass, deny → block; glob / matcher
 * matches are reported as unsupported).
 */
export function allowFileSources(data: unknown, unsupported: ReportItem[]): MigrationSource[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return []
  const d = data as Record<string, unknown>
  if (d.schemaVersion === undefined) {
    const list = Array.isArray(d.patterns) ? d.patterns : []
    return list.map((p, i) => ({ name: 'allow-patterns', scope: { kind: 'fleet' }, effect: 'pass', pattern: p, where: `patterns[${i}]` }))
  }
  const out: MigrationSource[] = []
  ;(Array.isArray(d.rules) ? d.rules : []).forEach((raw: unknown, i: number) => {
    const where = `rules[${i}]`
    const r = (raw ?? {}) as Record<string, unknown>
    const sel = (r.selector ?? {}) as Record<string, unknown>
    const scope = typeof sel.kind === 'string' && OLD_SELECTOR[sel.kind] ? OLD_SELECTOR[sel.kind](sel) : null
    const match = (r.match ?? {}) as Record<string, unknown>
    const shown = JSON.stringify(r.match ?? null)
    if (!scope) { unsupported.push({ where, pattern: shown, reason: `unknown selector ${JSON.stringify(r.selector ?? null)}` }); return }
    if (r.effect !== 'allow' && r.effect !== 'deny') { unsupported.push({ where, pattern: shown, reason: `unknown effect ${String(r.effect)}` }); return }
    if (typeof match.regex !== 'string') {
      unsupported.push({ where, pattern: shown, reason: typeof match.matcher === 'string' ? `built-in matcher '${match.matcher}' has no passbook form yet` : 'only regex matches migrate' })
      return
    }
    out.push({
      name: 'allow-patterns', scope, effect: r.effect === 'deny' ? 'block' : 'pass', pattern: match.regex, where,
      by: typeof r.createdBy === 'string' ? r.createdBy : undefined,
      at: typeof r.createdAt === 'string' ? r.createdAt : undefined,
      note: typeof r.note === 'string' ? r.note : undefined,
    })
  })
  return out
}

/** sbot user overrides: safePatterns → fleet pass, dangerousPatterns → fleet block. */
export function sbotConfigSources(data: unknown): MigrationSource[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return []
  const d = data as Record<string, unknown>
  const list = (k: string) => (Array.isArray(d[k]) ? (d[k] as unknown[]) : [])
  return [
    ...list('safePatterns').map((p, i): MigrationSource => ({ name: 'sbot-config', scope: { kind: 'fleet' }, effect: 'pass', pattern: p, where: `safePatterns[${i}]` })),
    ...list('dangerousPatterns').map((p, i): MigrationSource => ({ name: 'sbot-config', scope: { kind: 'fleet' }, effect: 'block', pattern: p, where: `dangerousPatterns[${i}]` })),
  ]
}

/** Validate a planned match the same way the CLI does (defensive; all should pass). */
export function plannedMatchOk(m: PassMatch): boolean {
  return parseMatch(formatMatch(m)).ok
}

// ─── report ─────────────────────────────────────────────────────────────────

export function renderReport(plan: MigrationPlan, ctx: { dryRun: boolean; at: string; files: { allow?: string; sbot?: string; passbook: string } }): string {
  const L: string[] = []
  const counts = Object.entries(plan.sourceCounts).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'
  L.push(`# passbook migration report${ctx.dryRun ? ' (dry run — nothing written)' : ''}`, '')
  L.push(`- at: ${ctx.at}`)
  if (ctx.files.allow) L.push(`- source: ${ctx.files.allow}`)
  if (ctx.files.sbot) L.push(`- source: ${ctx.files.sbot}`)
  L.push(`- target: ${ctx.files.passbook}`)
  L.push(`- input patterns: ${counts}`)
  const nHold = plan.entries.filter((e) => holdRecommended(e.flags)).length
  const nReview = plan.entries.filter((e) => !holdRecommended(e.flags) && e.flags.length > 0).length
  L.push(`- new entries: ${plan.entries.length} (hold recommended: ${nHold} · other review notes: ${nReview}) — all imported as pass`)
  L.push(`- merged: ${plan.merged.length} · dead (excluded): ${plan.dead.length} · invalid: ${plan.invalid.length} · unsupported: ${plan.unsupported.length} · already present: ${plan.present.length} · conflicts: ${plan.conflicts.length}`)
  L.push('', '> re: matches are case-sensitive in the passbook (the old patterns were not).', '')

  const hold = plan.entries.filter((e) => holdRecommended(e.flags))
  L.push(`## Hold recommended (${hold.length}) — imported as pass; owner decides`, '')
  L.push('These pass arbitrary code execution, file writes, repository changes, a whole path, or match anywhere.',
    'Migration keeps them as `pass` (no behaviour change). To hold one after migrating:',
    "`smon pass remove '<match>' && smon pass hold '<match>' --scope fleet`", '')
  for (const e of hold) {
    const why = e.flags.filter((f) => HOLD_FLAGS.includes(f)).map((f) => FLAG_TEXT[f]).join('; ')
    const from = e.origins.length ? ` ← ${e.origins.map((o) => `\`${o}\``).join(', ')}` : ''
    L.push(`- **hold recommended** \`${formatScope(e.scope)} ${e.effect} ${formatMatch(e.match)}\` — ${why}${from}`)
  }
  L.push('')

  const review = plan.entries.filter((e) => !holdRecommended(e.flags) && e.flags.length > 0)
  L.push(`## Other review notes (${review.length}) — imported as pass`, '')
  for (const e of review) L.push(`- \`${formatScope(e.scope)} ${e.effect} ${formatMatch(e.match)}\` — ${e.flags.map((f) => FLAG_TEXT[f]).join('; ')}`)
  L.push('')

  L.push(`## New entries (${plan.entries.length})`, '')
  for (const e of plan.entries) {
    const from = e.origins.length > 1 || e.origins[0] !== (('re' in e.match) ? e.match.re : '') ? ` ← ${e.origins.map((o) => `\`${o}\``).join(', ')}` : ''
    const mark = holdRecommended(e.flags) ? ' ⚑ hold recommended' : e.flags.length ? ' ⚑' : ''
    L.push(`- \`${formatScope(e.scope)} ${e.effect} ${formatMatch(e.match)}\`${mark}${from}`)
  }
  L.push('')

  L.push(`## Dead entries excluded (${plan.dead.length})`, '')
  for (const d of plan.dead) L.push(`- ${d.where} \`${d.pattern}\` — ${d.reason}`)
  L.push('')

  L.push(`## Merged (${plan.merged.length})`, '')
  for (const m of plan.merged) L.push(`- \`${m.pattern}\` → \`${m.into}\` (${m.reason})`)
  L.push('')

  if (plan.invalid.length || plan.unsupported.length) {
    L.push(`## Not migrated (${plan.invalid.length + plan.unsupported.length})`, '')
    for (const x of [...plan.invalid, ...plan.unsupported]) L.push(`- ${x.where} \`${x.pattern}\` — ${x.reason}`)
    L.push('')
  }
  if (plan.present.length || plan.conflicts.length) {
    L.push('## Against the existing passbook', '')
    for (const p of plan.present) L.push(`- already present: \`${p}\``)
    for (const c of plan.conflicts) L.push(`- conflict, skipped: \`${c}\``)
    L.push('')
  }
  return L.join('\n')
}
