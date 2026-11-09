/**
 * Deprecated aliases (passbook-design §1, phase P1): `smon allow …` and
 * `smon rules …` print a migration warning on stderr and forward to the
 * `smon pass` equivalent. Removed in P5.
 *
 *   smon allow add <regex> [--for <sel>] [--note]  → smon pass add  're:<regex>' [--scope <scope>]
 *   smon allow deny <regex> [--for <sel>] [--note] → smon pass block 're:<regex>' [--scope <scope>]
 *   smon allow remove <x>                          → smon pass remove <x | re:x>
 *   smon allow list                                → smon pass list
 *   smon rules list [--session] [--selector] [--json] → smon pass list [--session] [--scope] [--json]
 *   smon rules explain --session S -- <cmd>        → smon pass explain --session S -- <cmd>
 *
 * Old selectors map to scopes: all → fleet, profile=p → profile:p,
 * session=s → session:s, workers-of=M → crew:M.
 * These warnings are the only user-facing text that may name the old words.
 */
import { Command, Option } from 'commander'
import {
  emit,
  runPassExplain,
  runPassList,
  runPassRemove,
  runPassWrite,
  type PassDeps,
  type PassResult,
} from './pass.js'
import { findEntries, loadPassbook } from '../passbook/store.js'
import { homedir } from 'os'

export function deprecationWarning(oldCmd: string, newCmd: string): string {
  return `[DEPRECATED] '${oldCmd}' is replaced by '${newCmd}' — forwarding. The old command will be removed; use 'smon pass' (see: smon pass --help).`
}

/** Old `--for` selector → passbook scope text (unknown forms pass through for parseScope to reject). */
export function selectorToScope(sel: string): string {
  const s = sel.trim()
  if (s === 'all') return 'fleet'
  const eq = s.indexOf('=')
  if (eq <= 0) return s
  const key = s.slice(0, eq)
  const val = s.slice(eq + 1)
  if (key === 'workers-of') return `crew:${val}`
  if (key === 'profile' || key === 'session') return `${key}:${val}`
  return s
}

function withWarning(warning: string, r: PassResult): PassResult {
  return { ...r, err: [warning, ...r.err] }
}

const RE_NOTE = "  (old patterns become 're:' matches, which are case-sensitive now)"

export interface AliasAddOptions { for?: string; note?: string; matcher?: string; yes?: boolean }

export function aliasAllowWrite(kind: 'add' | 'deny', pattern: string | undefined, o: AliasAddOptions, deps: PassDeps = {}): PassResult {
  const effect = kind === 'add' ? 'pass' : 'block'
  const target = kind === 'add' ? 'smon pass add' : 'smon pass block'
  const warning = deprecationWarning(`smon allow ${kind}`, target) + '\n' + RE_NOTE
  if (o.matcher !== undefined) {
    return withWarning(warning, { code: 1, out: [], err: [`Error: --matcher has no passbook equivalent yet — nothing was stored`] })
  }
  const match = pattern === undefined ? undefined : `re:${pattern}`
  const scope = o.for !== undefined ? selectorToScope(o.for) : undefined
  return withWarning(warning, runPassWrite(effect, match, { scope, note: o.note }, deps))
}

export function aliasAllowRemove(target: string, deps: PassDeps = {}): PassResult {
  const warning = deprecationWarning('smon allow remove', 'smon pass remove')
  // An old regex was given bare; try it as given (id / exact match), then as `re:<regex>`.
  const file = loadPassbook(deps.home ?? homedir())
  const t = !file.error && findEntries(file.entries, target).length === 0 && findEntries(file.entries, `re:${target}`).length > 0
    ? `re:${target}`
    : target
  return withWarning(warning, runPassRemove(t, deps))
}

export function registerAllowAlias(program: Command): void {
  const allow = program
    .command('allow')
    .description('[DEPRECATED] use `smon pass` — forwards with a warning')

  allow
    .command('add')
    .description('[DEPRECATED] → smon pass add')
    .argument('[pattern]', 'Regex (stored as re:<regex>)')
    .option('--for <selector>', 'Old selector (all | profile=<p> | session=<s> | workers-of=<M>), mapped to a scope')
    .option('--note <text>', 'Free-text note')
    .addOption(new Option('--matcher <name>').hideHelp())
    .addOption(new Option('--yes').hideHelp())
    .action((pattern: string | undefined, o: AliasAddOptions) => emit(aliasAllowWrite('add', pattern, o)))

  allow
    .command('deny')
    .description('[DEPRECATED] → smon pass block')
    .argument('<pattern>', 'Regex (stored as re:<regex>)')
    .option('--for <selector>', 'Old selector, mapped to a scope')
    .option('--note <text>', 'Free-text note')
    .addOption(new Option('--yes').hideHelp())
    .action((pattern: string, o: AliasAddOptions) => emit(aliasAllowWrite('deny', pattern, o)))

  allow
    .command('remove')
    .description('[DEPRECATED] → smon pass remove')
    .argument('<pattern>', 'Entry id, or the old regex')
    .action((target: string) => emit(aliasAllowRemove(target)))

  allow
    .command('list')
    .description('[DEPRECATED] → smon pass list')
    .action(() => emit(withWarning(deprecationWarning('smon allow list', 'smon pass list'), runPassList())))
}

export function registerRulesAlias(program: Command): void {
  const rules = program
    .command('rules')
    .description('[DEPRECATED] use `smon pass list|explain` — forwards with a warning')

  rules
    .command('list')
    .description('[DEPRECATED] → smon pass list')
    .option('--session <name>', 'Only entries that apply to this session')
    .option('--selector <sel>', 'Old selector, mapped to a scope')
    .option('--json', 'Structured JSON output', false)
    .action((o: { session?: string; selector?: string; json?: boolean }) => {
      const scope = o.selector !== undefined ? selectorToScope(o.selector) : undefined
      emit(withWarning(deprecationWarning('smon rules list', 'smon pass list'), runPassList({ session: o.session, scope, json: o.json })))
    })

  rules
    .command('explain')
    .description('[DEPRECATED] → smon pass explain')
    .requiredOption('--session <name>', 'Session the request comes from')
    .argument('<command...>', 'Command text (quote it, after --)')
    .option('--json', 'Structured JSON output', false)
    .action((words: string[], o: { session: string; json?: boolean }) =>
      emit(withWarning(deprecationWarning('smon rules explain', 'smon pass explain'), runPassExplain(o.session, words.join(' '), o))))
}
