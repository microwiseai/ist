/**
 * pass command — smon's own approval rulebook (passbook-design §1, §2, §5).
 *
 *   smon pass add   <match> [--scope <scope>] [--reach segment|whole] [--note <text>]
 *   smon pass hold  <match> [...]            (always escalate, the bot is not consulted)
 *   smon pass block <match> [...]            (escalate as a refusal + warning)
 *   smon pass remove <id | exact match>
 *   smon pass list [--session S] [--scope <scope>] [--json]
 *   smon pass explain --session S [--json] -- '<command>'
 *
 *   scope: fleet | profile:<p> | session:<name|glob> | crew:<manager>
 *   match: re:<regex> | cmd:<program>[ <subcommand>] | script:</abs/path>[#sha256]
 *          | url:<http(s) URL> | domain:<host|*.host|*>   (fetch requests only; also --url / --domain)
 *          | tool:websearch                              (web search requests, any query; also --websearch)
 *   domain:* (any public host) and tool:websearch need a session / crew scope;
 *   fleet / profile scopes are refused unless --force-global.
 *   smon pass explain --session S --fetch -- '<url>'   (a bare http(s) URL is a fetch too)
 *   smon pass explain --session S --websearch -- '<query>'
 *
 * Store: ~/.ist/smon/passbook.json (../passbook/store.ts).
 * Exit codes: 1 writer / IO / match error, 2 scope required (owner terminal),
 * 3 scope not permitted / conflict / ambiguous remove.
 *
 * User-facing text here must not use another CLI's rule vocabulary (design §1);
 * the only exception is the deprecation path in passAlias.ts.
 */
import { homedir } from 'os'
import { Command, Option } from 'commander'
import { gatherCallerInfo, type CallerInfo } from './callerGuard.js'
import { resolveSessionContext } from '../rules/sessionContext.js'
import {
  applicableEntries,
  formatMatch,
  formatScope,
  parseMatch,
  parseScope,
  parseHttpUrl,
  isFetchMatch,
  isGlobalReachScope,
  isToolMatch,
  isWildcardMatch,
  matchAppliesTo,
  sortForDisplay,
  type PassEffect,
  type PassEntry,
  type PassReach,
  type PassScope,
  type SessionIdentity,
} from '../passbook/model.js'
import { addEntry, findEntries, loadPassbook, savePassbook, serializeEntry } from '../passbook/store.js'
import { PassbookProvider } from '../passbook/provider.js'
import { evaluateTierD, matchEntry } from '@ist/smon-approval'
import { isLegacyEntry, isProtectedEntry } from '../passbook/protect.js'
import { createCliNeutralSessionContextResolver } from './sessionContext.js'
import { checkRemove, checkScopeWrite, defaultScope, passWriterFromCaller, writerLabel, type PassWriter } from '../passbook/permission.js'
import { registerRequestCommand, runAddFromRequest } from './passRequest.js'
import { registerMigrateCommand } from './passMigrate.js'
import { registerReportCommand } from './passReport.js'

export interface PassResult {
  code: number
  out: string[]
  err: string[]
}

export interface PassDeps {
  home?: string
  caller?: CallerInfo
  now?: Date
  /** Session name → identity (tests inject; default reads isesh metadata under `home`). */
  identityOf?: (name: string) => SessionIdentity
}

export interface WriteOptions {
  scope?: string
  note?: string
  reach?: string
  /** Provenance stored on the entry (e.g. `request:<worker>`). */
  from?: string
  /** Scope check override for accepted requests: may the writer act for this request? (passRequest.ts) */
  fromRequest?: string
  /** Fetch URL prefix (= match `url:<url>`). */
  url?: string
  /** Fetch host (= match `domain:<host>`). */
  domain?: string
  /** Web search, any query (= match `tool:websearch`). */
  websearch?: boolean
  /** Permit a wildcard match (domain:* / tool:websearch) on a fleet / profile scope. */
  forceGlobal?: boolean
}

export type PassWriteResult = PassResult & { entry?: PassEntry; writer?: PassWriter }


const SCOPE_HELP = 'fleet | profile:<p> | session:<name|glob> | crew:<manager>. Default in a manager session: crew:<that manager>; required from the owner terminal'
const MATCH_HELP = "re:<regex> | cmd:<program>[ <subcommand>] | script:</abs/path>[#sha256] | url:<http(s) URL> | domain:<host|*.host|*> | tool:websearch (url/domain: fetch requests only; web search only by tool:websearch (any query; re: never tests a query); domain:* / tool:websearch need a session or crew scope)"

/**
 * The match text from the positional argument or --url / --domain / --websearch (exactly one). Pure.
 *   --url https://a.com/docs  → url:https://a.com/docs
 *   --domain '*.openai.com'   → domain:*.openai.com
 *   --websearch               → tool:websearch
 */
export function resolveMatchText(matchText: string | undefined, o: Pick<WriteOptions, 'url' | 'domain' | 'websearch'>): { text: string } | { error: string } {
  const given = [
    matchText !== undefined && matchText !== '' ? 'match' : null,
    o.url !== undefined ? '--url' : null,
    o.domain !== undefined ? '--domain' : null,
    o.websearch ? '--websearch' : null,
  ].filter(Boolean)
  if (given.length > 1) return { error: `give one match: a match argument, --url, --domain or --websearch (got ${given.join(' + ')})` }
  if (o.url !== undefined) return { text: `url:${o.url}` }
  if (o.domain !== undefined) return { text: `domain:${o.domain}` }
  if (o.websearch) return { text: 'tool:websearch' }
  if (!matchText) return { error: `a match is required (${MATCH_HELP})` }
  return { text: matchText }
}

function fail(code: number, ...err: string[]): PassResult {
  return { code, out: [], err }
}

export function identityResolver(deps: PassDeps): (name: string) => SessionIdentity {
  return deps.identityOf ?? ((name: string) => resolveSessionContext(name, deps.home ?? homedir()))
}

export function resolveWriter(action: string, deps: PassDeps): { writer: PassWriter } | { error: PassResult } {
  const info = deps.caller ?? gatherCallerInfo()
  const w = passWriterFromCaller(info)
  if (w.writer) return { writer: w.writer }
  const hint = w.worker
    ? '  Workers cannot change the passbook — send the command and the reason to your manager instead.'
    : '  Passbook changes come from the owner terminal or a tda-manager session.'
  return { error: fail(1, `Error: '${action}' refused — ${w.reason}.`, hint) }
}

function label(e: Pick<PassEntry, 'scope' | 'effect' | 'match'>): string {
  return `${formatScope(e.scope)} ${e.effect} ${formatMatch(e.match)}`
}

export function runPassWrite(effect: PassEffect, matchText: string | undefined, o: WriteOptions, deps: PassDeps = {}): PassWriteResult {
  if (o.fromRequest !== undefined) return runAddFromRequest(effect, matchText, o, deps)
  return writeEntry(effect, matchText, o, deps)
}

/** The shared write path (also used by accepted requests). */
export function writeEntry(effect: PassEffect, matchText: string | undefined, o: WriteOptions, deps: PassDeps = {}): PassWriteResult {
  const home = deps.home ?? homedir()
  const action = `smon pass ${effect === 'pass' ? 'add' : effect}`
  const w = resolveWriter(action, deps)
  if ('error' in w) return w.error
  const writer = w.writer

  const mt = resolveMatchText(matchText, o)
  if ('error' in mt) return fail(1, `Error: ${mt.error}`)
  const m = parseMatch(mt.text)
  if (!m.ok) return fail(1, `Error: ${m.error}`)

  let reach: PassReach | undefined
  if (o.reach !== undefined) {
    if (o.reach !== 'segment' && o.reach !== 'whole') return fail(1, `Error: --reach must be segment or whole (got '${o.reach}')`)
    if (isFetchMatch(m.value)) return fail(1, 'Error: --reach applies to command matches only (url/domain judge the whole fetch URL)')
    if (isToolMatch(m.value)) return fail(1, 'Error: --reach applies to command matches only (tool:websearch judges the whole request)')
    reach = o.reach
  }

  let scope: PassScope | null = defaultScope(writer)
  if (o.scope !== undefined) {
    const p = parseScope(o.scope)
    if (!p.ok) return fail(3, `Error: ${p.error}`)
    scope = p.value
  }
  if (!scope) return fail(2, `Error: --scope is required from the owner terminal (${SCOPE_HELP.split('.')[0]})`)
  if (isWildcardMatch(m.value) && isGlobalReachScope(scope) && !o.forceGlobal) {
    return fail(3,
      `Error: '${formatMatch(m.value)}' on scope ${formatScope(scope)} would pass every ${'tool' in m.value ? 'web search' : 'public-host fetch'} for sessions across crews — give a narrower scope (--scope session:<name> or crew:<manager>), or --force-global to mean it`)
  }
  const perm = checkScopeWrite(writer, scope, identityResolver(deps))
  if (!perm.ok) return fail(3, `Error: scope not permitted — ${perm.reason}`)

  const file = loadPassbook(home)
  if (file.error) return fail(1, `Error: ${file.path}: ${file.error} — not modified`)
  const r = addEntry(file.entries, { scope, effect, match: m.value, reach, note: o.note, by: writerLabel(writer), now: deps.now, from: o.from ?? null })
  if (r.kind === 'exists') return { code: 0, out: [`Entry already exists: ${label(r.entry)} (${r.entry.id})`], err: [], entry: r.entry, writer }
  if (r.kind === 'conflict') {
    return fail(3, `Error: ${r.entry.id} already gives ${formatScope(r.entry.scope)} ${formatMatch(r.entry.match)} the effect '${r.entry.effect}' — remove it first`)
  }
  try {
    savePassbook(file, r.entries, home, deps.now)
  } catch (e) {
    return fail(1, `Error: ${e instanceof Error ? e.message : String(e)}`)
  }
  return { code: 0, out: [`Added ${r.entry.id}: ${label(r.entry)}`], err: [], entry: r.entry, writer }
}

export function runPassRemove(target: string, deps: PassDeps = {}): PassResult {
  const home = deps.home ?? homedir()
  const w = resolveWriter('smon pass remove', deps)
  if ('error' in w) return w.error
  const file = loadPassbook(home)
  if (file.error) return fail(1, `Error: ${file.path}: ${file.error} — not modified`)
  const found = findEntries(file.entries, target)
  if (found.length === 0) return fail(1, `Error: no entry with id or match '${target}'`)
  if (found.length > 1) {
    return fail(3, `Error: '${target}' is used by ${found.length} entries — remove by id:`, ...found.map((e) => `  ${e.id}  ${formatScope(e.scope)} ${e.effect}`))
  }
  const entry = found[0]
  const perm = checkRemove(w.writer, entry, identityResolver(deps))
  if (!perm.ok) return fail(3, `Error: may not remove — ${perm.reason}`)
  const rest = file.entries.filter((e) => e !== entry)
  try {
    savePassbook(file, rest, home, deps.now)
  } catch (e) {
    return fail(1, `Error: ${e instanceof Error ? e.message : String(e)}`)
  }
  return { code: 0, out: [`Removed ${entry.id}: ${label(entry)}`, `Entries left: ${rest.length}`], err: [] }
}

function identityLine(who: SessionIdentity): string {
  return `session ${who.name}: profile=${who.profile ?? '(none)'} crew-of=${who.manager ?? '(none)'}`
}

function table(entries: PassEntry[]): string[] {
  const w = (s: string, n: number) => (s.length >= n ? s + ' ' : s.padEnd(n))
  const out = [`${w('ID', 12)}${w('SCOPE', 26)}${w('EFFECT', 7)}${w('MATCH', 44)}${w('BY', 16)}NOTE`]
  for (const e of entries) {
    const reach = e.reach === 'whole' ? ' [whole]' : ''
    out.push(`${w(e.id, 12)}${w(formatScope(e.scope), 26)}${w(e.effect, 7)}${w(formatMatch(e.match) + reach, 44)}${w(e.by, 16)}${e.note ?? ''}`)
  }
  return out
}

export interface ListOptions { session?: string; scope?: string; json?: boolean }

export function runPassList(o: ListOptions = {}, deps: PassDeps = {}): PassResult {
  const file = loadPassbook(deps.home ?? homedir())
  if (file.error) return fail(1, `Error: ${file.path}: ${file.error}`)
  let scopeText: string | undefined
  if (o.scope !== undefined) {
    const p = parseScope(o.scope)
    if (!p.ok) return fail(3, `Error: ${p.error}`)
    scopeText = formatScope(p.value)
  }
  const who = o.session ? identityResolver(deps)(o.session) : undefined
  let entries = who ? applicableEntries(file.entries, who) : sortForDisplay(file.entries)
  if (scopeText) entries = entries.filter((e) => formatScope(e.scope) === scopeText)

  if (o.json) {
    const body = {
      path: file.path,
      ...(who ? { session: who } : {}),
      entries: entries.map(serializeEntry),
      invalid: file.invalid.map(({ index, error }) => ({ index, error })),
    }
    return { code: 0, out: [JSON.stringify(body, null, 2)], err: [] }
  }
  const out: string[] = []
  if (who) out.push(identityLine(who))
  if (entries.length === 0) {
    out.push(file.entries.length === 0 ? `No passbook entries (${file.path}).` : 'No entries match.')
    if (file.entries.length === 0) out.push("Add one with: smon pass add 'cmd:<program>' --scope <scope>")
  } else {
    out.push(`Passbook entries (${entries.length}) — strongest effect first, then narrowest scope:`)
    out.push(...table(entries))
  }
  for (const i of file.invalid) out.push(`⚠ entries[${i.index}] skipped: ${i.error}`)
  return { code: 0, out, err: [] }
}

export type ExplainEffect = 'pass' | 'hold' | 'block' | 'none'

export interface ExplainVerdict {
  effect: ExplainEffect
  /** Passbook entry that decided it (null = built-in safety line / SAFE list / no match). */
  entry: string | null
  scope: string | null
  match: string | null
  reason: string
  /** Raw gate outcome (MATCH | NO_MATCH | DENY) and whether only a human may decide. */
  outcome: string
  humanOnly: boolean
}

export interface ExplainDeps extends PassDeps {
  /** Session workspace / scratchpad for the gate (default: isesh + smon-approval resolver). */
  sessionPaths?: (session: string) => unknown
}

/** gate outcome → passbook vocabulary. Pure. */
export function verdictEffect(v: { outcome: string; humanOnly?: boolean }): ExplainEffect {
  if (v.outcome === 'MATCH') return 'pass'
  if (v.outcome === 'DENY') return 'block'
  return v.humanOnly ? 'hold' : 'none'
}

/**
 * The verdict the approval gate gives `command` in `session`: the SAME
 * evaluateTierD the watch / gatekeeper run, with this session's passbook view
 * (passbook.json + allow-patterns as fleet pass), identity and script hashing.
 */
/** Display-only split of a command line into segments (&&, ||, ;, |, newline). Not the gate's parser. */
export function roughSegments(command: string): string[] {
  const parts = command.split(/&&|\|\||;|\||\n/).map((s) => s.trim()).filter(Boolean)
  return parts.length ? parts : [command]
}

/** Is `text` a fetch URL for explain: --fetch, or a bare http(s) URL (one word). Pure. */
/** Request kind for explain: --websearch, --fetch / bare http(s) URL, else a command. Pure. */
export function explainKind(text: string, o: { fetch?: boolean; websearch?: boolean } = {}): 'bash' | 'fetch' | 'websearch' {
  if (o.websearch) return 'websearch'
  return isFetchText(text, o.fetch) ? 'fetch' : 'bash'
}

export function isFetchText(text: string, forced?: boolean): boolean {
  if (forced) return true
  const t = text.trim()
  return !/\s/.test(t) && /^https?:\/\//i.test(t)
}

export function explainVerdict(session: string, command: string, deps: ExplainDeps & { fetch?: boolean; websearch?: boolean } = {}): { who: SessionIdentity; verdict: ExplainVerdict; warning: string | null; builtin: PassEntry[]; kind: 'bash' | 'fetch' | 'websearch' } {
  const home = deps.home ?? homedir()
  const provider = new PassbookProvider({ home, checkMs: 0, ...(deps.identityOf ? { identityOf: deps.identityOf } : {}) })
  const ctx = provider.forSession(session)
  let paths: unknown
  try { paths = (deps.sessionPaths ?? defaultSessionPaths())(session) } catch { paths = undefined }
  const kind = explainKind(command, deps)
  const fetch = kind === 'fetch'
  const target = kind === 'bash' ? command : command.trim()
  const v = evaluateTierD(
    session,
    (kind === 'fetch'
      ? { type: 'fetch', action: 'Fetch', target, fullMatch: target, isQuestion: false }
      : kind === 'websearch'
        // contract design-web-approval-1022: sbot request type 'websearch', target = the query
        ? { type: 'websearch', action: 'websearch', target, fullMatch: `Web Search("${target}")`, isQuestion: false }
        : { type: 'bash', action: 'Bash', target: command, fullMatch: command, isQuestion: false }) as any,
    { passbook: ctx.passbook, identity: ctx.identity, passbookContext: ctx.passbookContext, home, ...(paths ? { session: paths as any } : {}) },
  )
  const hit = v.entry ? provider.entries().find((e) => e.id === v.entry) : undefined
  // built-in protection / legacy allow-patterns entries are not in passbook.json, so
  // list the ones that match this command (or decided it) next to the passbook table
  const probes = fetch ? [{ text: target, url: true }] : kind === 'websearch' ? [{ text: target, websearch: true }] : roughSegments(command).map((text) => ({ text }))
  const builtin = provider.entries().filter((e) =>
    (isProtectedEntry(e) || isLegacyEntry(e)) &&
    (e.id === v.entry || probes.some((p) => { try { return matchEntry(e, p, ctx.identity, ctx.passbookContext) } catch { return false } })),
  ) as unknown as PassEntry[]
  return {
    kind,
    builtin,
    who: ctx.identity as SessionIdentity,
    warning: provider.error ? `passbook not applied (fail-closed): ${provider.error}` : null,
    verdict: {
      effect: verdictEffect(v),
      entry: v.entry ?? null,
      scope: hit ? formatScope(hit.scope as PassScope) : null,
      match: hit ? formatMatch(hit.match as any) : null,
      reason: String(v.reason ?? ''),
      outcome: String(v.outcome),
      humanOnly: v.humanOnly === true,
    },
  }
}

/** Engine reason codes in passbook words for display (JSON keeps the raw code). Pure. */
export function displayReason(reason: string): string {
  return reason.replace(/\bdeny\b/gi, 'block').replace(/\ballow(ed)?\b/gi, 'pass')
}

let sessionPathsResolver: ((s: string) => unknown) | null = null
function defaultSessionPaths(): (s: string) => unknown {
  return (sessionPathsResolver ??= createCliNeutralSessionContextResolver())
}

export function runPassExplain(session: string, command: string, o: { json?: boolean; fetch?: boolean; websearch?: boolean } = {}, deps: ExplainDeps = {}): PassResult {
  if (o.fetch && o.websearch) return fail(1, 'Error: give --fetch or --websearch, not both')
  if (o.fetch && !parseHttpUrl(command)) return fail(1, `Error: --fetch needs an http(s) URL without credentials (got '${command}') — such a fetch always goes to a human`)
  const file = loadPassbook(deps.home ?? homedir())
  const who0 = identityResolver(deps)(session)
  const { who, verdict, warning, builtin, kind } = explainVerdict(session, command, { ...deps, fetch: o.fetch, websearch: o.websearch, identityOf: deps.identityOf ?? identityResolver(deps) })
  // url/domain entries only apply to a fetch, tool:websearch to a web search, re/cmd/script to a command.
  const entries = (file.error ? [] : applicableEntries(file.entries, who0)).filter((e) => matchAppliesTo(e.match, kind))
  if (o.json) {
    const b = builtin.map((e) => ({ ...serializeEntry(e), from: e.from ?? null }))
    return { code: 0, out: [JSON.stringify({ session: who, command, request: kind, verdict, entries: entries.map(serializeEntry), builtin: b, ...(warning ? { warning } : {}) }, null, 2)], err: [] }
  }
  const out = [identityLine(who), kind === 'fetch' ? `fetch: ${command.trim()}` : kind === 'websearch' ? `web search: ${command.trim()}` : `command: ${command}`]
  const by = verdict.entry ? ` — ${verdict.entry} (${verdict.scope ?? '?'} ${verdict.match ?? '?'})` : ''
  out.push(`verdict: ${verdict.effect}${by} — ${displayReason(verdict.reason)}`)
  if (warning) out.push(`⚠ ${warning}`)
  if (entries.length === 0) {
    out.push(kind === 'fetch' ? 'No passbook url/domain entries apply to this session (a fetch without one always goes to a human).'
      : kind === 'websearch' ? 'No passbook tool:websearch entry applies to this session (a web search without one always goes to a human).'
      : 'No passbook entries apply to this session.')
  }
  else out.push(`Entries that apply (${entries.length}):`, ...table(entries))
  if (builtin.length) {
    out.push(`Built-in protection / legacy allow-patterns.json entries matching this command (${builtin.length}):`, ...table(builtin))
  }
  return { code: 0, out, err: [] }
}

export function emit(r: PassResult): void {
  for (const l of r.out) console.log(l)
  for (const l of r.err) console.error(l)
  if (r.code !== 0) process.exit(r.code)
}

export function registerPassCommand(program: Command): void {
  const pass = program
    .command('pass')
    .description("smon's approval rulebook (~/.ist/smon/passbook.json): pass / hold / block entries per scope")

  const writer = (name: string, effect: PassEffect, desc: string) =>
    pass
      .command(name)
      .description(desc)
      .argument('[match]', MATCH_HELP)
      .option('--scope <scope>', SCOPE_HELP)
      .addOption(new Option('--reach <reach>', 'What a re: match is tested against: segment (each command, default) | whole (the full command line)').choices(['segment', 'whole']))
      .option('--url <url>', 'Fetch URL prefix on a path boundary (same as the match url:<url>; http/https only). Fetch requests only')
      .option('--domain <host>', "Fetch host: exact (example.com), any subdomain ('*.example.com', apex excluded), or '*' = any PUBLIC http(s) host on port 80/443 (localhost / private / link-local IPs never match; needs a session or crew scope). Same as domain:<host>. Fetch requests only")
      .option('--websearch', 'Web search requests, any query (same as the match tool:websearch — the only match for web searches; needs a session or crew scope)')
      .option('--force-global', 'Write domain:* / tool:websearch on a fleet or profile scope anyway (passes it for sessions across crews)')
      .option('--note <text>', 'Free-text note stored with the entry')
      .option('--from-request <id>', "Take the match from an open request (q_xxxxxxxx, see: smon pass request --list) and close it as accepted")
      .action((match: string | undefined, o: WriteOptions) => emit(runPassWrite(effect, match, o)))

  writer('add', 'pass', 'Add a pass entry (smon sends the one-time approve key)')
  writer('hold', 'hold', 'Add a hold entry (always escalate; the bot is not consulted)')
  writer('block', 'block', 'Add a block entry (escalate as a refusal, with a warning)')
  registerRequestCommand(pass)
  registerMigrateCommand(pass)
  registerReportCommand(pass)

  pass
    .command('remove')
    .description('Remove an entry by id (p_xxxxxxxx) or by its exact match text when unambiguous')
    .argument('<target>', 'Entry id or exact match text (e.g. cmd:imessenger send)')
    .action((target: string) => emit(runPassRemove(target)))

  pass
    .command('list')
    .description('List passbook entries (strongest effect first, then narrowest scope)')
    .option('--session <name>', 'Only entries whose scope applies to this session')
    .option('--scope <scope>', 'Only entries with exactly this scope')
    .option('--json', 'Structured JSON output', false)
    .action((o: ListOptions) => emit(runPassList(o)))

  pass
    .command('explain')
    .description("Show which entries apply when a session runs a command: smon pass explain --session S -- '<command>' (a fetch: --fetch -- '<url>', or just the bare http(s) URL; a web search: --websearch -- '<query>')")
    .requiredOption('--session <name>', 'Session the request comes from')
    .argument('<command...>', 'Command text (quote it, after --), or the URL of a fetch')
    .option('--fetch', 'Judge the argument as a fetch URL (url/domain entries)', false)
    .option('--websearch', 'Judge the argument as a web search query (tool:websearch entries)', false)
    .option('--json', 'Structured JSON output', false)
    .action((words: string[], o: { session: string; json?: boolean; fetch?: boolean; websearch?: boolean }) => emit(runPassExplain(o.session, words.join(' '), o)))
}
