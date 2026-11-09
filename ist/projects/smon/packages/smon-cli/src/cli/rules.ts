/**
 * rules command — inspect the deterministic (Tier D) rules that drive smon
 * auto-approval, with their target selector and SOURCE (design §1.5).
 *
 *   smon rules list [--session S] [--selector <sel>] [--json]
 *   smon rules explain --session S -- '<command>'
 *
 * Sources:
 *   - smon / legacy — ~/.ist/smon/allow-patterns.json (scoped rules, `smon allow`)
 *   - user-config   — ~/.ist/sbot/config.json { dangerousPatterns, safePatterns }
 *   - built-in      — @ist/sbot getBuiltinRules(): DANGEROUS / SAFE / SAFE_PATH
 *
 * Read-only: never mutates any rule store.
 */

import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { Command } from 'commander'
import { getBuiltinRules } from '@ist/sbot'
import { AutoApproveRules, evaluateTierD, segmentCommand, commandText } from '@ist/smon-approval'
import { loadAllowPatterns, isEnforcedNow } from './allow.js'
import {
  formatMatch,
  formatSelector,
  parseSelector,
  selectorApplies,
  specificity,
  type Rule,
  type SessionContext,
} from '../rules/selector.js'
import { loadRuleFile } from '../rules/store.js'
import { resolveSessionContext } from '../rules/sessionContext.js'

/** Path to sbot's user safety-pattern overrides (shared with @ist/sbot safety). */
function sbotConfigFile(): string {
  return join(homedir(), '.ist', 'sbot', 'config.json')
}

interface UserOverrides {
  dangerousPatterns: string[]
  safePatterns: string[]
}

/**
 * Read ~/.ist/sbot/config.json user overrides. Missing file / malformed JSON /
 * non-array fields → empty arrays (never throws).
 */
export function loadUserSafetyOverrides(): UserOverrides {
  try {
    const f = sbotConfigFile()
    if (existsSync(f)) {
      const data = JSON.parse(readFileSync(f, 'utf-8'))
      return {
        dangerousPatterns: Array.isArray(data?.dangerousPatterns) ? data.dangerousPatterns : [],
        safePatterns: Array.isArray(data?.safePatterns) ? data.safePatterns : [],
      }
    }
  } catch {
    // ignore — treat as no overrides
  }
  return { dangerousPatterns: [], safePatterns: [] }
}

export type RowEffect = 'allow' | 'deny' | 'forbid' | 'safe'

export interface RuleRow {
  selector: string
  effect: RowEffect
  match: string
  source: string
  id: string
  /** Applied by the running watch gate today (see allow.ts NOT_ENFORCED_NOTE). */
  enforced: boolean
}

function sourceLabel(r: Rule): string {
  if (r.source.type === 'legacy') return 'legacy (v1 pattern)'
  const who = r.createdBy ? r.createdBy : ''
  const day = r.createdAt ? r.createdAt.slice(5, 10) : ''
  const meta = [who, day].filter(Boolean).join(', ')
  return meta ? `${r.source.type} (${meta})` : r.source.type
}

const EFFECT_ORDER: Record<RowEffect, number> = { deny: 0, allow: 1, forbid: 2, safe: 3 }

/**
 * Build the listing rows: stored rules (filtered by session context / selector)
 * plus the built-in and user-config rules (all shown under selector `all`).
 */
export function buildRuleRows(
  rules: Rule[],
  opts: { session?: SessionContext; selector?: string } = {},
): RuleRow[] {
  const stored = rules
    .filter((r) => !opts.session || selectorApplies(r.selector, opts.session))
    .filter((r) => !opts.selector || formatSelector(r.selector) === opts.selector)
    .map((r) => ({ rule: r, spec: specificity(r.selector) }))
    .sort((a, b) => a.spec - b.spec || EFFECT_ORDER[a.rule.effect] - EFFECT_ORDER[b.rule.effect])
    .map(({ rule }) => ({
      selector: formatSelector(rule.selector),
      effect: rule.effect,
      match: formatMatch(rule.match),
      source: sourceLabel(rule),
      id: rule.id,
      enforced: isEnforcedNow(rule),
    }))
  if (opts.selector && opts.selector !== 'all') return stored
  const builtin = getBuiltinRules()
  const user = loadUserSafetyOverrides()
  const fixed = (effect: RowEffect, source: string) => (match: string): RuleRow => ({ selector: 'all', effect, match, source, id: '-', enforced: true })
  return [
    ...stored,
    ...user.dangerousPatterns.map(fixed('forbid', 'user-config dangerousPatterns')),
    ...builtin.dangerous.map(fixed('forbid', 'sbot built-in DENY')),
    ...user.safePatterns.map(fixed('safe', 'user-config safePatterns')),
    ...builtin.safe.map(fixed('safe', 'sbot built-in SAFE')),
    ...builtin.safePath.map(fixed('safe', 'sbot built-in SAFE_PATH')),
  ]
}

/**
 * Assemble the full rules snapshot (JSON shape kept backward-compatible:
 * builtin / userOverrides / autoApprove / sources, plus `rules` and `invalid`).
 */
export function collectRules(opts: { session?: string; selector?: string } = {}) {
  const builtin = getBuiltinRules()
  const userOverrides = loadUserSafetyOverrides()
  const file = loadRuleFile()
  const autoApprove = loadAllowPatterns()
  const session = opts.session ? resolveSessionContext(opts.session) : undefined
  return {
    builtin,        // { dangerous, safe, safePath }
    userOverrides,  // { dangerousPatterns, safePatterns }
    autoApprove,    // string[] — 'all' allow regexes (what the watch gate applies today)
    rules: buildRuleRows(file.rules, { session, selector: opts.selector }),
    invalid: file.invalid,
    ...(file.error ? { error: file.error } : {}),
    ...(session ? { session } : {}),
    sources: {
      builtin: '@ist/sbot getBuiltinRules()',
      userOverrides: sbotConfigFile(),
      autoApprove: file.path,
    },
  }
}

function contextLine(c: SessionContext): string {
  return `session ${c.name}: manager=${c.manager ?? '(none)'} profile=${c.profile ?? '(none)'}`
}

function printTable(rows: RuleRow[]): void {
  const w = (s: string, n: number) => (s.length >= n ? s + ' ' : s.padEnd(n))
  console.log(`${w('SELECTOR', 26)}${w('EFFECT', 8)}${w('MATCH', 40)}${w('SOURCE', 34)}ID`)
  for (const r of rows) {
    console.log(`${w(r.selector, 26)}${w(r.effect, 8)}${w(r.match, 40)}${w(r.source, 34)}${r.id}${r.enforced ? '' : '  (not enforced yet)'}`)
  }
}

export interface ExplainResult {
  session: SessionContext
  gate: { outcome: string; reason: string; rule: string }
  segments: { text: string; rules: { id: string; selector: string; effect: string; match: string; enforced: boolean }[] }[] | { error: string }
}

/**
 * Explain a command for session S:
 *   - gate: the SAME evaluateTierD the watch runs today (with the 'all' allow regexes)
 *   - segments: per command segment, the stored scoped rules that apply to S and match
 *     (informational until the gate takes session context — design §8).
 */
export function explainCommand(sessionName: string, command: string): ExplainResult {
  const session = resolveSessionContext(sessionName)
  const file = loadRuleFile()
  const verdict = evaluateTierD(
    session.name,
    { type: 'bash', action: 'Bash', target: command, fullMatch: command, isQuestion: false },
    { autoApproveRules: new AutoApproveRules(file.error ? [] : loadAllowPatterns()) },
  )
  const applicable = file.rules.filter((r) => selectorApplies(r.selector, session) && 'regex' in r.match)
  const seg = segmentCommand(command)
  const segments: ExplainResult['segments'] = !seg.ok
    ? { error: seg.reason }
    : seg.segments
        .filter((s) => s.kind === 'command')
        .map((s) => {
          const text = commandText(s)
          const rules = applicable
            .filter((r) => { try { return new RegExp((r.match as { regex: string }).regex, 'i').test(text) } catch { return false } })
            .map((r) => ({ id: r.id, selector: formatSelector(r.selector), effect: r.effect, match: formatMatch(r.match), enforced: isEnforcedNow(r) }))
          return { text, rules }
        })
  return { session, gate: { outcome: verdict.outcome, reason: verdict.reason, rule: verdict.rule }, segments }
}

/**
 * Register the `rules` command group.
 */
export function registerRulesCommand(program: Command): void {
  const rulesCmd = program
    .command('rules')
    .description('Inspect Tier D rules (scoped smon rules / user overrides / built-in)')

  rulesCmd
    .command('list')
    .description('List Tier D rules with selector and source, most specific first')
    .option('--session <name>', 'Only rules that apply to this session (shows its resolved manager/profile)')
    .option('--selector <sel>', 'Only rules with exactly this selector (e.g. workers-of=smon-mgr)')
    .option('--json', 'Emit structured JSON instead of a table', false)
    .action((options: { json?: boolean; session?: string; selector?: string }) => {
      let selector: string | undefined
      if (options.selector) {
        const p = parseSelector(options.selector)
        if (!p.ok) {
          console.error(`Error: ${p.error}`)
          process.exit(3)
        }
        selector = formatSelector(p.value)
      }
      const snap = collectRules({ session: options.session, selector })

      if (options.json) {
        console.log(JSON.stringify(snap, null, 2))
        return
      }
      console.log('=== smon Tier D rules ===')
      if (snap.session) console.log(contextLine(snap.session))
      if (snap.error) console.log(`⚠ ${snap.sources.autoApprove}: ${snap.error} — no stored rules applied`)
      for (const i of snap.invalid) console.log(`⚠ rules[${i.index}] ignored: ${i.error}`)
      console.log('')
      printTable(snap.rules)
      console.log('')
    })

  rulesCmd
    .command('explain')
    .description("Explain how a command is judged for a session: smon rules explain --session S -- '<command>'")
    .requiredOption('--session <name>', 'Session the prompt would appear in')
    .argument('<command...>', 'Command text (quote it, after --)')
    .option('--json', 'Emit structured JSON', false)
    .action((words: string[], options: { session: string; json?: boolean }) => {
      const r = explainCommand(options.session, words.join(' '))
      if (options.json) {
        console.log(JSON.stringify(r, null, 2))
        return
      }
      console.log(contextLine(r.session))
      console.log(`gate (enforced today): ${r.gate.outcome} — ${r.gate.reason}`)
      if ('error' in r.segments) {
        console.log(`segments: unparseable (${r.segments.error})`)
        return
      }
      console.log('segments (stored scoped rules applying to this session):')
      r.segments.forEach((s, i) => {
        const list = s.rules.length === 0
          ? 'none'
          : s.rules.map((x) => `${x.effect} ${x.id} [${x.selector}]${x.enforced ? '' : ' (not enforced yet)'}`).join('; ')
        console.log(`  [${i + 1}] ${s.text}  → ${list}`)
      })
    })
}
