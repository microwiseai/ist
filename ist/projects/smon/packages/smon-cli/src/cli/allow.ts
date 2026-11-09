/**
 * allow command — manage scoped auto-approve rules (design §1.3, §2, §6.2).
 *
 *   smon allow add '<regex>'                          # default --for workers-of=<caller manager>
 *   smon allow add --for <selector> '<regex>'
 *   smon allow add --for session=<M> --matcher own-worker-approve
 *   smon allow deny --for <selector> '<regex>'
 *   smon allow remove <rule-id | exact regex>
 *   smon allow list
 *
 * Store: ~/.ist/smon/allow-patterns.json (v2, v1 migrated on first write; see
 * ../rules/store.ts). Exit codes: 1 caller/IO/regex error, 2 --for required
 * (owner terminal), 3 selector not permitted / conflict / glob hits workers
 * without --yes / ambiguous remove.
 *
 * Enforcement (interim): the watch gate currently applies only `all` allow
 * regex rules (= the v1 `patterns` view). Other rules are stored and listed but
 * not enforced until the smon-approval gate takes session context (design §8);
 * the CLI says so on every such write.
 *
 * GATED: while SCOPED_RULE_WRITES_ENABLED is false (../rules/featureFlags.ts)
 * the commands run the legacy v1 path (`legacyAllow*`): add = immediate global
 * allow, remove/list by exact regex, no v2 conversion; scoped options and
 * `deny` are refused without storing anything.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { Command, Option } from 'commander'
import { SCOPED_RULE_WRITES_ENABLED, SCOPED_UNAVAILABLE } from '../rules/featureFlags.js'
import { gatherCallerInfo, type CallerInfo } from './callerGuard.js'
import {
  formatMatch,
  formatSelector,
  parseSelector,
  sortBySpecificity,
  validateMatch,
  type Effect,
  type Match,
  type Rule,
} from '../rules/selector.js'
import { addRule, allAllowRegexes, loadRuleFile, saveRules } from '../rules/store.js'
import { checkSelectorWrite, defaultSelector, globHitsWorkers, writerFromCaller, writerLabel } from '../rules/writePermission.js'
import { listSessionsWithManager } from '../rules/sessionContext.js'
import { passbookGateRegexes } from '../passbook/bridge.js'

/**
 * Regexes the watch gate applies today: `all` allow rules of the old file plus
 * the passbook's fleet pass entries (interim bridge, ../passbook/bridge.ts).
 */
export function loadAllowPatterns(home: string = homedir()): string[] {
  const f = loadRuleFile(home)
  const old = f.error ? [] : allAllowRegexes(f.rules)
  return [...old, ...passbookGateRegexes(home).filter((r) => !old.includes(r))]
}

export function isEnforcedNow(r: Pick<Rule, 'selector' | 'effect' | 'match'>): boolean {
  return r.selector.kind === 'all' && r.effect === 'allow' && 'regex' in r.match
}

export const NOT_ENFORCED_NOTE =
  "Note: stored, but NOT enforced yet — the watch gate applies only 'all' allow regex rules until the gate integration (scoped-rules design §8)."

export interface AllowResult {
  code: number
  out: string[]
  err: string[]
}

export interface AllowDeps {
  home?: string
  caller?: CallerInfo
  now?: Date
  /** Scoped (v2) writes enabled; default SCOPED_RULE_WRITES_ENABLED. Tests override. */
  scoped?: boolean
}

export interface WriteArgs {
  effect: Effect
  pattern?: string
  for?: string
  matcher?: string
  note?: string
  yes?: boolean
}

function fail(code: number, ...err: string[]): AllowResult {
  return { code, out: [], err }
}

function resolveWriter(action: string, deps: AllowDeps) {
  const info = deps.caller ?? gatherCallerInfo()
  const { writer, reason } = writerFromCaller(info)
  if (!writer) {
    return {
      error: fail(
        1,
        `Error: '${action}' denied — ${reason}.`,
        '  Rule changes are owner-only: run from a terminal outside ist sessions, or from a tda-manager session.',
      ),
    }
  }
  return { writer }
}

export function runAllowWrite(args: WriteArgs, deps: AllowDeps = {}): AllowResult {
  const home = deps.home ?? homedir()
  const action = args.effect === 'deny' ? 'smon allow deny' : 'smon allow add'
  const w = resolveWriter(action, deps)
  if ('error' in w) return w.error!
  const writer = w.writer!

  // match
  let match: Match
  if (args.matcher) {
    if (args.pattern) return fail(1, 'Error: give either a regex or --matcher, not both')
    if (args.effect === 'deny') return fail(1, 'Error: --matcher is allow-only')
    const m = validateMatch({ matcher: args.matcher })
    if (!m.ok) return fail(1, `Error: ${m.error}`)
    match = m.value
  } else {
    if (!args.pattern) return fail(1, 'Error: a regex pattern (or --matcher) is required')
    const m = validateMatch({ regex: args.pattern })
    if (!m.ok) return fail(1, `Error: Invalid regex pattern: ${args.pattern}`)
    match = m.value
  }

  // selector
  let selector = defaultSelector(writer)
  if (args.for !== undefined) {
    const p = parseSelector(args.for)
    if (!p.ok) return fail(3, `Error: ${p.error}`)
    selector = p.value
  }
  if (!selector) {
    return fail(2, "Error: --for <selector> is required outside a manager session (all | profile=<p> | session=<name|glob> | workers-of=<manager>)")
  }
  const perm = checkSelectorWrite(writer, selector)
  if (!perm.ok) return fail(3, `Error: selector not permitted — ${perm.reason}`)
  const hits = globHitsWorkers(selector, listSessionsWithManager(home))
  if (hits.length > 0 && !args.yes) {
    return fail(3, `Error: '${formatSelector(selector)}' also matches worker sessions: ${hits.join(', ')}`, '  Use session=<exact name> for a manager-only rule, or re-run with --yes.')
  }

  // store
  const file = loadRuleFile(home)
  if (file.error) return fail(1, `Error: ${file.path}: ${file.error} — not modified`)
  const r = addRule(file.rules, { selector, effect: args.effect, match, createdBy: writerLabel(writer), note: args.note, now: deps.now })
  const label = `${formatSelector(selector)} ${args.effect} ${formatMatch(match)}`
  if (r.kind === 'exists') return { code: 0, out: [`Rule already exists: ${label} (${r.rule.id})`], err: [] }
  if (r.kind === 'conflict') return fail(3, `Error: conflicts with ${r.rule.id} (${formatSelector(r.rule.selector)} ${r.rule.effect} ${formatMatch(r.rule.match)}) — remove it first`)
  saveRules(r.rules, home)
  const out = [`Added rule ${r.rule.id}: ${label}`]
  if (file.schemaVersion === 1) out.push(`Migrated ${file.path} to schemaVersion 2 (${file.rules.length} legacy pattern(s) kept as 'all' allow rules)`)
  if (!isEnforcedNow(r.rule)) out.push(NOT_ENFORCED_NOTE)
  return { code: 0, out, err: [] }
}

export function runAllowRemove(target: string, deps: AllowDeps = {}): AllowResult {
  const home = deps.home ?? homedir()
  const w = resolveWriter('smon allow remove', deps)
  if ('error' in w) return w.error!
  const writer = w.writer!
  const file = loadRuleFile(home)
  if (file.error) return fail(1, `Error: ${file.path}: ${file.error} — not modified`)

  let found = file.rules.filter((r) => r.id === target)
  if (found.length === 0) {
    // v1 compatibility: exact regex string
    found = file.rules.filter((r) => 'regex' in r.match && r.match.regex === target)
    if (found.length > 1) {
      return fail(3, `Error: '${target}' is used by ${found.length} rules — remove by id:`, ...found.map((r) => `  ${r.id}  ${formatSelector(r.selector)} ${r.effect}`))
    }
  }
  if (found.length === 0) return fail(1, `Pattern not found: ${target}`)
  const rule = found[0]
  const perm = checkSelectorWrite(writer, rule.selector)
  if (!perm.ok) return fail(3, `Error: may not remove ${rule.id} — ${perm.reason}`)
  const rest = file.rules.filter((r) => r !== rule)
  saveRules(rest, home)
  return { code: 0, out: [`Removed rule ${rule.id}: ${formatSelector(rule.selector)} ${rule.effect} ${formatMatch(rule.match)}`, `Remaining rules: ${rest.length}`], err: [] }
}

export function runAllowList(deps: AllowDeps = {}): AllowResult {
  const file = loadRuleFile(deps.home ?? homedir())
  if (file.error) return fail(1, `Error: ${file.path}: ${file.error}`)
  const out: string[] = []
  if (file.rules.length === 0) {
    out.push('No allow rules configured.', 'Use "smon allow add <pattern>" to add one.')
  } else {
    out.push(`Rules (${file.rules.length}):`)
    for (const r of sortBySpecificity(file.rules)) {
      out.push(`  ${r.id}  ${formatSelector(r.selector).padEnd(24)} ${r.effect.padEnd(5)} ${formatMatch(r.match)}${isEnforcedNow(r) ? '' : '  (not enforced yet)'}`)
    }
  }
  for (const i of file.invalid) out.push(`  ⚠ rules[${i.index}] ignored: ${i.error}`)
  return { code: 0, out, err: [] }
}

function emit(r: AllowResult): void {
  for (const l of r.out) console.log(l)
  for (const l of r.err) console.error(l)
  if (r.code !== 0) process.exit(r.code)
}

// ─── Legacy v1 path (active while scoped writes are gated off) ──────────────

/** v1 file write `{ patterns }` (atomic: temp → rename) — the pre-2b format. */
export function saveAllowPatterns(patterns: string[], home: string = homedir()): void {
  const dir = join(home, '.ist', 'smon')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const file = join(dir, 'allow-patterns.json')
  const tmp = `${file}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify({ patterns }, null, 2))
  renameSync(tmp, file)
}

const RULE_ID_RE = /^r_[0-9a-f]{8}$/

/** Raw v1 `patterns` (exactly as stored — like the pre-2b loader, no filtering). */
function readV1Patterns(path: string): string[] {
  try {
    const data = JSON.parse(readFileSync(path, 'utf-8'))
    return Array.isArray(data?.patterns) ? data.patterns.filter((p: unknown): p is string => typeof p === 'string') : []
  } catch {
    return []
  }
}

function refuse(what: string): AllowResult {
  return fail(1, `Error: ${what} ${SCOPED_UNAVAILABLE}.`)
}

/**
 * v1 `smon allow add <regex>`: immediate global allow. On a file that is
 * already v2 (written by a scoped-enabled build) the pattern is added as an
 * `all` allow rule so the file stays readable and the mirror stays in sync —
 * never a v1→v2 conversion.
 */
export function legacyAllowAdd(pattern: string | undefined, deps: AllowDeps = {}): AllowResult {
  const home = deps.home ?? homedir()
  const w = resolveWriter('smon allow add', deps)
  if ('error' in w) return w.error!
  if (!pattern) return fail(1, 'Error: a regex pattern is required')
  try { new RegExp(pattern, 'i') } catch { return fail(1, `Error: Invalid regex pattern: ${pattern}`) }

  const file = loadRuleFile(home)
  if (file.error) return fail(1, `Error: ${file.path}: ${file.error} — not modified`)
  if (file.schemaVersion === 2) {
    const r = addRule(file.rules, { selector: { kind: 'all' }, effect: 'allow', match: { regex: pattern }, createdBy: writerLabel(w.writer!), now: deps.now })
    if (r.kind === 'exists') return { code: 0, out: [`Pattern already exists: ${pattern}`], err: [] }
    if (r.kind === 'conflict') return fail(3, `Error: conflicts with ${r.rule.id} (all deny ${formatMatch(r.rule.match)})`)
    saveRules(r.rules, home)
    return { code: 0, out: [`Added pattern: ${pattern}`, `Total patterns: ${allAllowRegexes(r.rules).length}`], err: [] }
  }
  const patterns = readV1Patterns(file.path)
  if (patterns.includes(pattern)) return { code: 0, out: [`Pattern already exists: ${pattern}`], err: [] }
  patterns.push(pattern)
  saveAllowPatterns(patterns, home)
  return { code: 0, out: [`Added pattern: ${pattern}`, `Total patterns: ${patterns.length}`], err: [] }
}

/** v1 `smon allow remove <exact regex>`. Rule ids are refused (scoped feature). */
export function legacyAllowRemove(target: string, deps: AllowDeps = {}): AllowResult {
  const home = deps.home ?? homedir()
  const w = resolveWriter('smon allow remove', deps)
  if ('error' in w) return w.error!
  const file = loadRuleFile(home)
  if (file.error) return fail(1, `Error: ${file.path}: ${file.error} — not modified`)

  if (file.schemaVersion === 2) {
    const hit = file.rules.find((r) => isEnforcedNow(r) && 'regex' in r.match && r.match.regex === target)
    if (!hit) return RULE_ID_RE.test(target) ? refuse('Removing a rule by id') : fail(1, `Pattern not found: ${target}`)
    const rest = file.rules.filter((r) => r !== hit)
    saveRules(rest, home)
    return { code: 0, out: [`Removed pattern: ${target}`, `Remaining patterns: ${allAllowRegexes(rest).length}`], err: [] }
  }
  const patterns = readV1Patterns(file.path)
  const idx = patterns.indexOf(target)
  if (idx === -1) return RULE_ID_RE.test(target) ? refuse('Removing a rule by id') : fail(1, `Pattern not found: ${target}`)
  patterns.splice(idx, 1)
  saveAllowPatterns(patterns, home)
  return { code: 0, out: [`Removed pattern: ${target}`, `Remaining patterns: ${patterns.length}`], err: [] }
}

/** v1 `smon allow list`: the patterns the watch gate applies. */
export function legacyAllowList(deps: AllowDeps = {}): AllowResult {
  const file = loadRuleFile(deps.home ?? homedir())
  const patterns = file.error ? [] : file.schemaVersion === 2 ? allAllowRegexes(file.rules) : readV1Patterns(file.path)
  const out: string[] = []
  if (patterns.length === 0) {
    out.push('No allow patterns configured.', 'Use "smon allow add <pattern>" to add one.')
  } else {
    out.push(`Allow patterns (${patterns.length}):`, ...patterns.map((p) => `  ${p}`))
  }
  const other = file.rules.length - file.rules.filter(isEnforcedNow).length
  if (other > 0) out.push(`(${other} stored scoped rule(s) not applied — see "smon rules list")`)
  return { code: 0, out, err: [] }
}

// ─── Dispatch (flag-gated) ───────────────────────────────────────────────────

export interface AddOptions { for?: string; matcher?: string; note?: string; yes?: boolean }

export function allowAdd(pattern: string | undefined, o: AddOptions, deps: AllowDeps = {}): AllowResult {
  if (deps.scoped ?? SCOPED_RULE_WRITES_ENABLED) return runAllowWrite({ effect: 'allow', pattern, ...o }, deps)
  const used = [o.for !== undefined && '--for', o.matcher !== undefined && '--matcher', o.note !== undefined && '--note', o.yes === true && '--yes'].filter(Boolean)
  if (used.length > 0) return refuse(`'smon allow add ${used.join(' ')}'`)
  return legacyAllowAdd(pattern, deps)
}

export function allowDeny(pattern: string, o: Omit<AddOptions, 'matcher'>, deps: AllowDeps = {}): AllowResult {
  if (deps.scoped ?? SCOPED_RULE_WRITES_ENABLED) return runAllowWrite({ effect: 'deny', pattern, ...o }, deps)
  return refuse("'smon allow deny'")
}

export function allowRemove(target: string, deps: AllowDeps = {}): AllowResult {
  return (deps.scoped ?? SCOPED_RULE_WRITES_ENABLED) ? runAllowRemove(target, deps) : legacyAllowRemove(target, deps)
}

export function allowList(deps: AllowDeps = {}): AllowResult {
  return (deps.scoped ?? SCOPED_RULE_WRITES_ENABLED) ? runAllowList(deps) : legacyAllowList(deps)
}

export function registerAllowCommand(program: Command, scoped: boolean = SCOPED_RULE_WRITES_ENABLED): void {
  const allowCmd = program
    .command('allow')
    .description(scoped
      ? 'Manage scoped auto-approve rules (selector + allow/deny + regex)'
      : 'Manage Tier D autoApproveRules (runtime auto-approve regex patterns)')

  const selHelp = 'Target selector: all | profile=<p> | session=<name|glob> | workers-of=<manager>. Default in a manager session: workers-of=<that manager>; required elsewhere'
  // Scoped options stay registered (so using them gets the clear "not available"
  // error instead of commander's "unknown option"), but are hidden from help.
  const opt = (flags: string, desc: string) => {
    const o = new Option(flags, desc)
    return scoped ? o : o.hideHelp()
  }

  allowCmd
    .command('add')
    .description(scoped ? 'Add an allow rule' : 'Add a runtime allow pattern')
    .argument('[pattern]', 'Regex pattern string')
    .addOption(opt('--for <selector>', selHelp))
    .addOption(opt('--matcher <name>', 'Built-in matcher instead of a regex (own-worker-approve)'))
    .addOption(opt('--note <text>', 'Free-text note stored with the rule'))
    .addOption(opt('--yes', 'Confirm a session=<glob> that also matches worker sessions'))
    .action((pattern: string | undefined, o: AddOptions) => emit(allowAdd(pattern, o, { scoped })))

  allowCmd
    .command('deny', { hidden: !scoped })
    .description('Add a deny rule (a matching segment is never auto-approved for the selected sessions)')
    .argument('<pattern>', 'Regex pattern string')
    .addOption(opt('--for <selector>', selHelp))
    .addOption(opt('--note <text>', 'Free-text note stored with the rule'))
    .addOption(opt('--yes', 'Confirm a session=<glob> that also matches worker sessions'))
    .action((pattern: string, o: AddOptions) => emit(allowDeny(pattern, o, { scoped })))

  allowCmd
    .command('remove')
    .description(scoped ? 'Remove a rule by id (or by exact regex when unambiguous)' : 'Remove a runtime allow pattern')
    .argument('<pattern>', scoped ? 'Rule id (r_xxxxxxxx) or exact regex string' : 'Regex pattern string to remove')
    .action((target: string) => emit(allowRemove(target, { scoped })))

  allowCmd
    .command('list')
    .description(scoped ? 'List stored rules' : 'List current allow patterns')
    .action(() => emit(allowList({ scoped })))
}
