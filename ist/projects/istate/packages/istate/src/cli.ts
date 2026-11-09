#!/usr/bin/env node
/**
 * @ist/istate - standalone `istate` CLI
 *
 * A thin wrapper over {@link handleState} (the exact handler `isesh state`
 * dispatches to) with `programName = 'istate'`. Subcommands, options and
 * defaults mirror `isesh state` one-to-one, so `istate <cmd> ...` and
 * `isesh state <cmd> ...` read/write the same ~/.ist/state files and resolve
 * the same "current session" (shared {@link getCurrentSessionId} chain:
 * IST_SESSION_NAME -> LOGSESSION_NAME -> UCL_SESSION_ID -> tmux `#S`).
 *
 * Differences from `isesh state` (all strictly additive / safer):
 *   - `--namespace <id>` accepted next to `-p/--profile` (handler already supports it).
 *   - When the command would resolve the CURRENT session implicitly and no
 *     session can be detected, istate fails with a clear error instead of
 *     silently using the `default` session (`--session default` restores that).
 *   - Unknown options, bad `--scope` values and excess arguments are errors.
 *   - `drop` / `rename` (whole session scope) are istate-only commands: session
 *     hosts no longer touch sessions/<id>.json themselves (state-decoupling §3.2).
 *
 * Zero runtime dependencies: a tiny purpose-built argv parser (no commander).
 */

import * as fs from 'fs';
import * as path from 'path';
import { handleState, type StateCommandOptions } from './commands';
import { detectCurrentSessionId } from './state';
import { normalizeScope, type StateScopeInput } from './types';

export const PROGRAM_NAME = 'istate';

type OptKind = 'flag' | 'value';
interface OptSpec {
  /** Key in StateCommandOptions. */
  key: keyof StateCommandOptions;
  kind: OptKind;
  long: string;
  short?: string;
  help: string;
  arg?: string;
}

interface CommandSpec {
  name: string;
  args: string[]; // required positional names
  description: string;
  defaultScope?: StateScopeInput;
  options: OptSpec[];
  examples?: string[];
}

const SCOPE_HELP = 'State scope: session, namespace (alias: profile), global';

function scopeOpt(help = SCOPE_HELP): OptSpec {
  return { key: 'scope', kind: 'value', long: 'scope', arg: '<scope>', help };
}
const SESSION_OPT: OptSpec = {
  key: 'session', kind: 'value', long: 'session', short: 's', arg: '<name>',
  help: 'Session ID (for session scope; default: current session)',
};
const PROFILE_OPT: OptSpec = {
  key: 'profile', kind: 'value', long: 'profile', short: 'p', arg: '<name>',
  help: 'Profile ID (alias of --namespace)',
};
const NAMESPACE_OPT: OptSpec = {
  key: 'namespace', kind: 'value', long: 'namespace', arg: '<name>',
  help: 'Namespace ID (for namespace scope; env: IST_STATE_NAMESPACE)',
};
const COMMON = [SESSION_OPT, PROFILE_OPT, NAMESPACE_OPT];

export const COMMANDS: CommandSpec[] = [
  {
    name: 'get',
    args: ['key'],
    description:
      'Get a state value\n\n' +
      '  Default: prints the value, or "(undefined)" when absent; exit 0 either way (legacy).\n' +
      '  --strict (fail-closed) exit codes:\n' +
      '    0  found       stdout = value\n' +
      '    2  not found   state file absent (ENOENT), key absent, or value null/""; stdout empty\n' +
      '    1  error       state file unreadable or not a JSON object (reason on stderr),\n' +
      '                   or a usage / session / namespace error\n' +
      '  --json (implies --strict, same exit codes) prints one JSON line:\n' +
      '    {"found":true,"value":<v>} | {"found":false,"reason":"no-file|no-key|empty"}\n' +
      '    | {"found":false,"error":"<msg>"}',
    defaultScope: 'session',
    options: [
      scopeOpt(),
      ...COMMON,
      { key: 'strict', kind: 'flag', long: 'strict', help: 'Fail-closed exit codes: 0 found, 2 not found, 1 read/parse error' },
      { key: 'json', kind: 'flag', long: 'json', help: 'One-line JSON result ({found,value} / {found,reason} / {found,error}); implies --strict' },
    ],
    examples: [
      'istate get mykey --strict           exit 0 + value | 2 absent | 1 unreadable/corrupt',
      'istate get mykey --json --scope global',
    ],
  },
  {
    name: 'set',
    args: ['key', 'value'],
    description: 'Set a state value (defaults to your own session state)',
    defaultScope: 'session',
    options: [
      scopeOpt(),
      ...COMMON,
      { key: 'allowGlobal', kind: 'flag', long: 'allow-global', help: 'Explicitly allow writing to GLOBAL state (requires --reason)' },
      { key: 'reason', kind: 'value', long: 'reason', arg: '<text>', help: 'Reason for the GLOBAL write (required with --allow-global)' },
      { key: 'ttl', kind: 'value', long: 'ttl', arg: '<dur>', help: 'Expire after a duration, e.g. 7d, 12h, 30m, 1d12h (sets meta.expiresAt)' },
      { key: 'durable', kind: 'flag', long: 'durable', help: 'Mark as a durable shared contract: never expires, never gc-collected' },
    ],
  },
  {
    name: 'list',
    args: [],
    description: 'List all state keys (shows all scopes by default)',
    options: [
      scopeOpt('Filter by scope: session, namespace (alias: profile), global'),
      ...COMMON,
      { key: 'verbose', kind: 'flag', long: 'verbose', short: 'v', help: 'Show values and metadata summary (author/age/state/expiry)' },
      { key: 'stale', kind: 'flag', long: 'stale', help: 'Show only expired (stale) keys' },
    ],
  },
  {
    name: 'delete',
    args: ['key'],
    description: 'Delete a state value',
    defaultScope: 'session',
    options: [scopeOpt(), ...COMMON],
  },
  {
    name: 'path',
    args: [],
    description: 'Show state file path',
    defaultScope: 'session',
    options: [scopeOpt(), ...COMMON],
  },
  {
    name: 'gc',
    args: [],
    description:
      'Garbage-collect state (archive-first, then delete past retention)\n\n' +
      '  Stage 1: expired non-durable keys -> ~/.ist/state/archive/<scope>/ (kept, not deleted).\n' +
      '  Stage 2: archived entries older than 30 days are hard-deleted (--purge = delete now).\n' +
      '  Durable keys are never touched. Default scans ALL scopes.',
    options: [
      scopeOpt('Restrict to one scope: session, namespace (alias: profile), global (default: all)'),
      ...COMMON,
      { key: 'mine', kind: 'flag', long: 'mine', help: 'Only collect entries authored by the current session' },
      { key: 'dryRun', kind: 'flag', long: 'dry-run', help: 'Report the plan only; change nothing' },
      { key: 'purge', kind: 'flag', long: 'purge', help: 'Hard-delete archived entries immediately (skip the 30-day retention)' },
      { key: 'migrate', kind: 'flag', long: 'migrate', help: 'Print a migration PLAN for legacy keys only (never mutates)' },
    ],
    examples: [
      'istate gc --dry-run             Preview what would be archived/deleted',
      'istate gc --mine                Only collect keys authored by this session',
      'istate gc --scope global        Restrict to the global scope',
      'istate gc --migrate --dry-run   Print a migration PLAN only (no changes)',
    ],
  },
  {
    name: 'drop',
    args: [],
    description:
      'Drop a whole session scope (archive-first)\n\n' +
      '  Archives every key of sessions/<id>.json into ~/.ist/state/archive/session/<id>.json\n' +
      '  (hard-deleted by `gc` after 30 days), then removes sessions/<id>.json + .meta.json.\n' +
      '  --session is REQUIRED (never the implicit current session). Refuses when the\n' +
      '  session has durable keys unless --force.',
    options: [
      { ...SESSION_OPT, help: 'Session ID to drop (required)' },
      { key: 'dryRun', kind: 'flag', long: 'dry-run', help: 'Report the plan only; change nothing' },
      { key: 'force', kind: 'flag', long: 'force', help: 'Drop even if the session has durable keys (they are archived too)' },
    ],
    examples: [
      'istate drop --session old-worker --dry-run   Preview',
      'istate drop --session old-worker             Archive + remove its state',
    ],
  },
  {
    name: 'rename',
    args: ['new'],
    description:
      'Rename a session scope: move sessions/<old>.json (+ .meta.json) to <new>\n\n' +
      '  --session <old> is REQUIRED. Refuses when <new> already has state unless --force,\n' +
      '  in which case <new>\'s existing state is archived (archive/session/<new>.json) first.',
    options: [
      { ...SESSION_OPT, help: 'Current (old) session ID (required)' },
      { key: 'dryRun', kind: 'flag', long: 'dry-run', help: 'Report the plan only; change nothing' },
      { key: 'force', kind: 'flag', long: 'force', help: 'Overwrite an existing <new> (its state is archived first)' },
    ],
    examples: [
      'istate rename --session old-name new-name',
      'istate rename --session old-name new-name --force   Archive existing new-name state, then replace',
    ],
  },
];

const VALID_SCOPES = ['session', 'namespace', 'profile', 'global'];

function readVersion(): string {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8')
    ) as { version?: string };
    return pkg.version || 'unknown';
  } catch {
    return 'unknown';
  }
}

export function mainUsage(): string {
  const lines = [
    `Usage: ${PROGRAM_NAME} <command> [options]`,
    '',
    'Scoped JSON state store (same data as `isesh state`, ~/.ist/state).',
    '',
    'Commands:',
  ];
  for (const c of COMMANDS) {
    const sig = [c.name, ...c.args.map(a => `<${a}>`)].join(' ');
    lines.push(`  ${sig.padEnd(22)}${c.description.split('\n')[0]}`);
  }
  lines.push(
    '',
    'Options:',
    '  -h, --help            Show help (also: istate <command> --help)',
    '  -V, --version         Show version',
    '',
    'Current session = IST_SESSION_NAME | LOGSESSION_NAME | UCL_SESSION_ID | tmux #S (ist-- stripped).',
  );
  return lines.join('\n');
}

export function commandUsage(c: CommandSpec): string {
  const sig = [c.name, ...c.args.map(a => `<${a}>`)].join(' ');
  const lines = [`Usage: ${PROGRAM_NAME} ${sig} [options]`, '', c.description, '', 'Options:'];
  for (const o of c.options) {
    const flags = `${o.short ? `-${o.short}, ` : '    '}--${o.long}${o.arg ? ` ${o.arg}` : ''}`;
    const def =
      o.key === 'scope' && c.defaultScope ? ` (default: "${c.defaultScope}")` : '';
    lines.push(`  ${flags.padEnd(26)}${o.help}${def}`);
  }
  lines.push(`  ${'-h, --help'.padEnd(26)}Show help for this command`);
  if (c.examples) {
    lines.push('', 'Examples:', ...c.examples.map(e => `  ${e}`));
  }
  return lines.join('\n');
}

interface Parsed {
  positionals: string[];
  options: Record<string, string | boolean>;
  help: boolean;
}

/** Parse argv for one command. Throws Error(message) on invalid input. */
function parseArgs(c: CommandSpec, argv: string[]): Parsed {
  const out: Parsed = { positionals: [], options: {}, help: false };
  let i = 0;
  let rest = false;
  while (i < argv.length) {
    const tok = argv[i++];
    // After `--`, and for negative numbers like `-1`, treat as positional.
    if (rest || tok === '-' || /^-\d/.test(tok) || !tok.startsWith('-')) {
      out.positionals.push(tok);
      continue;
    }
    if (tok === '--') {
      rest = true;
      continue;
    }
    if (tok === '-h' || tok === '--help') {
      out.help = true;
      continue;
    }
    let name: string;
    let inline: string | undefined;
    let spec: OptSpec | undefined;
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      name = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
      inline = eq >= 0 ? tok.slice(eq + 1) : undefined;
      spec = c.options.find(o => o.long === name);
    } else {
      name = tok.slice(1, 2);
      inline = tok.length > 2 ? tok.slice(2) : undefined;
      spec = c.options.find(o => o.short === name);
    }
    if (!spec) throw new Error(`unknown option '${tok}' for '${c.name}'`);
    if (spec.kind === 'flag') {
      if (inline !== undefined) throw new Error(`option '--${spec.long}' does not take a value`);
      out.options[spec.key] = true;
    } else {
      let v = inline;
      if (v === undefined) {
        if (i >= argv.length) throw new Error(`option '--${spec.long} ${spec.arg}' argument missing`);
        v = argv[i++];
      }
      out.options[spec.key] = v;
    }
  }
  return out;
}

/**
 * Does this invocation resolve the CURRENT session implicitly (no --session)?
 * Mirrors where handleState calls getCurrentSessionId() for scope ids.
 */
function needsImplicitSession(cmd: string, opts: StateCommandOptions): boolean {
  if (opts.session) return false;
  const scope = opts.scope ? normalizeScope(opts.scope) : undefined;
  switch (cmd) {
    case 'get':
    case 'set':
    case 'delete':
    case 'path':
      return scope === 'session';
    case 'list':
      return scope === undefined || scope === 'session';
    case 'gc':
      return !!opts.mine || scope === 'session';
    default:
      return false;
  }
}

export const NO_SESSION_ERROR =
  'No current session detected (IST_SESSION_NAME / LOGSESSION_NAME / UCL_SESSION_ID ' +
  'are unset and not inside tmux). Run inside an isesh session, or pass ' +
  '--session <id> (e.g. --session default) or --scope namespace|global.';

/** Run the CLI. Returns the process exit code (never calls process.exit). */
export function runCli(argv: string[]): number {
  const [cmdName, ...rest] = argv;

  if (cmdName === undefined) {
    console.error(mainUsage());
    return 1;
  }
  if (cmdName === '-h' || cmdName === '--help' || cmdName === 'help') {
    const target = cmdName === 'help' ? COMMANDS.find(c => c.name === rest[0]) : undefined;
    console.log(target ? commandUsage(target) : mainUsage());
    return 0;
  }
  if (cmdName === '-V' || cmdName === '--version') {
    console.log(readVersion());
    return 0;
  }

  const c = COMMANDS.find(x => x.name === cmdName);
  if (!c) {
    console.error(`Error: unknown command '${cmdName}'\n\n${mainUsage()}`);
    return 1;
  }

  let parsed: Parsed;
  try {
    parsed = parseArgs(c, rest);
  } catch (e) {
    console.error(`Error: ${(e as Error).message}\n\n${commandUsage(c)}`);
    return 1;
  }
  if (parsed.help) {
    console.log(commandUsage(c));
    return 0;
  }
  if (parsed.positionals.length < c.args.length) {
    const missing = c.args[parsed.positionals.length];
    console.error(`Error: missing required argument '${missing}'\n\n${commandUsage(c)}`);
    return 1;
  }
  if (parsed.positionals.length > c.args.length) {
    console.error(
      `Error: too many arguments for '${c.name}' (expected ${c.args.length}, got ${parsed.positionals.length}). ` +
        'Quote values containing spaces.'
    );
    return 1;
  }

  const options: StateCommandOptions = {
    ...(parsed.options as Partial<StateCommandOptions>),
    verbose: parsed.options.verbose === true,
    programName: PROGRAM_NAME,
  };
  if (options.scope === undefined && c.defaultScope) options.scope = c.defaultScope;
  if (options.scope !== undefined && !VALID_SCOPES.includes(options.scope)) {
    console.error(`Error: invalid --scope '${options.scope}' (expected: session, namespace, profile, global)`);
    return 1;
  }

  if (needsImplicitSession(c.name, options) && !detectCurrentSessionId()) {
    console.error(`Error: ${NO_SESSION_ERROR}`);
    return 1;
  }

  const [key, value] = parsed.positionals;
  return handleState(c.name, key, value, options);
}

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}
