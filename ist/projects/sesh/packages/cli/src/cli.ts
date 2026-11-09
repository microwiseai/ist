#!/usr/bin/env node
/**
 * @ist/sesh - CLI entry point
 *
 * Extended logsession CLI with session config management
 *
 * Commands handled directly:
 *   - start, list, show, set, delete, archive
 *   - prompt list/show/add/delete
 *
 *   - supervisor shutdown (ConPTY control plane)
 *
 * Passthrough commands (forwarded to ilogsession):
 *   - attach, stop, kill
 */

// Prevent stdin consumption in while loops (except for 'prompt add' which needs stdin)
// See: architecture/issue-stdin-consumption.md
const args = process.argv.slice(2);
const needsStdin = args[0] === 'prompt' && args[1] === 'add';
if (!needsStdin && !process.stdin.isTTY) {
  process.stdin.destroy();
}

import { Command } from 'commander';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as session from '@ist/sesh-session';
import * as prompt from '@ist/sesh-prompt';
import { passthrough } from './passthrough.js';
import { handleSupervisorShutdown } from './supervisor.js';
import { maybeEnsureVSCodeTabTitle } from './vscode-tab-title.js';
import { FileSystemRegistry, type Profile } from '@ist/loggable-core';

function collect(value: string, previous: string[]) {
  return previous.concat([value]);
}

const pkgPath = path.join(__dirname, '..', 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));

const program = new Command();

program
  .name('isesh')
  .description('Session configuration management for IST ecosystem')
  .version(pkg.version);

// ============================================
// Session Commands
// ============================================

program
  .command('start <name>')
  .description('Start session with saved config')
  .option('-d, --detach', 'Start in background')
  .option('-p, --profile <name>', 'Profile to use (for uncreated sessions)')
  .option('-w, --workspace <path>', 'Workspace directory (for uncreated sessions)')
  .option('--env-var <KEY=VAL>', 'Inject a session-local env var, e.g. CLAUDE_CODE_* (repeatable)', collect, [])
  .option('--cli <type>', 'CLI type override: claude, cursor, codex, gemini, copilot, agy')
  .action(async (name, options) => {
    // NDEF-1: exit DETERMINISTICALLY on handleStart's code. handleStart awaits full session
    // registration (createSession → active-session + metadata + daemon registry), so the CLI's
    // exit becomes a reliable "the session is now manageable (kill/rename)" signal. Without
    // process.exit the win32 daemon-mode pipe handle can keep the process alive non-
    // deterministically, so a caller could not tell when registration had completed. (Matches the
    // delete/rename actions, which already process.exit.)
    // D17: inside a VS Code terminal, make the tab show the session name (best-effort, never fails start).
    await maybeEnsureVSCodeTabTitle();
    process.exit(await session.handleStart(name, options));
  });

program
  .command('list')
  .description('List running sessions (use -a for all)')
  .option('-a, --all', 'Show all sessions (stopped and archived too)')
  .option('-r, --running', '[deprecated] Running-only is now the default (no-op for text; narrows --json)')
  .option('-p, --profile <name>', 'Filter by profile')
  .option('-j, --json', 'Output in JSON format (full list unless -r; schema unchanged)')
  .action(async (options) => {
    await session.handleList(options);
  });

program
  .command('show <name>')
  .description('Show session config')
  .action((name) => {
    session.handleShow(name);
  });

program
  .command('set <name> <key> [value]')
  .description('Update session config field')
  // Settable top-level keys below MUST stay in sync with SETTABLE_CONFIG_FIELDS
  // (@ist/sesh-core SSOT). Any key not in that list is stored under session variables.
  .addHelpText('after', `
Available keys:
  profile     Profile name to use for this session
  workspace   Working directory path
  cli         CLI type: claude, cursor, codex, gemini, copilot, agy
  <custom>    Any other key is stored in session variables

Examples:
  isesh set my-session profile my-profile
  isesh set my-session workspace /path/to/project
  isesh set my-session cli cursor
  isesh set my-session my-var "custom value"
`)
  .action((name, key, value) => {
    session.handleSet(name, key, value);
  });

program
  .command('delete [name]')
  .description('Delete session (config + prompts by default)')
  .option('--all', 'Also delete logs')
  .option('--config-only', 'Delete only config (keep prompts, logs)')
  .option('--pattern <glob>', 'Delete sessions matching glob pattern')
  .option('--dry-run', 'Show what would be deleted without actually deleting')
  .addHelpText('after', `
Default behavior:
  Deletes config, prompts and the stale
  active-session file for clean re-creation. Running sessions are refused
  (single) or skipped (--pattern) — stop them first.
  For bulk cleanup of idle sessions prefer the reversible 'isesh prune'.

Options:
  --all          Also delete logs directory
  --config-only  Legacy behavior - only delete config file
  --pattern      Delete multiple sessions matching glob pattern
  --dry-run      Preview what would be deleted

Examples:
  isesh delete my-session              # Clean delete (config + prompts)
  isesh delete my-session --all        # Full purge including logs
  isesh delete my-session --config-only  # Keep prompts/logs
  isesh delete --pattern 'aiagent-*' --all  # Delete all aiagent-* sessions
  isesh delete --pattern 'test-*' --dry-run  # Preview matching sessions
`)
  .action(async (name, options) => {
    if (options.pattern) {
      process.exit(await session.handleDeletePattern(options.pattern, options));
    } else if (name) {
      process.exit(await session.handleDelete(name, options));
    } else {
      console.error('Error: Either <name> or --pattern is required');
      process.exit(1);
    }
  });

program
  .command('prune [names...]')
  .description('Archive long-idle sessions (dry run unless --yes; reversible with --restore)')
  .option('--older-than <age>', 'Idle threshold: e.g. 30d, 2w, 12h', '30d')
  .option('-p, --profile <name>', 'Only prune sessions with this profile (repeatable)', collect, [])
  .option('--orphans', 'Also prune logs-only dirs that have no session config')
  .option('--yes', 'Actually archive (default is a dry run)')
  .option('--restore [batch]', 'Restore a prune batch (optionally only [names...]); no value lists batches')
  .option('-v, --verbose', 'Dry run: list every candidate')
  .option('-j, --json', 'JSON output')
  .addHelpText('after', `
Archive-first: nothing is deleted. Each pruned session's config, prompts, logs
and active-session file are MOVED to
  ~/.ist/archive/prune-<date>/ (manifest.json + entries.jsonl journal)
and can be put back with --restore.

Always kept (no override):
  - running sessions
  - managers: profile tda-manager (profile only — session names are not
    considered). Profile = session config, else active-session file — the
    same sessions 'itda list -a' shows. Logs metadata is not consulted.
  - archived templates
  - anything active within --older-than (newest of logs/config/active mtimes)
  - logs-only orphans unless --orphans

Examples:
  isesh prune                               # dry run, idle > 30d
  isesh prune --older-than 60d -p tda-worker -v
  isesh prune --older-than 30d --orphans --yes
  isesh prune --restore                     # list batches
  isesh prune --restore prune-2026-10-01    # restore a whole batch
  isesh prune --restore prune-2026-10-01 my-worker other-worker
`)
  .action(async (names: string[], options) => {
    const profile = options.profile?.length ? options.profile : undefined;
    process.exit(await session.handlePrune({ ...options, profile }, names));
  });

program
  .command('archive <name>')
  .description('Archive a session')
  .action((name) => {
    session.handleArchive(name);
  });

program
  .command('rename <old-name> <new-name>')
  .description('Rename a session')
  .addHelpText('after', `
Renames all session artifacts:
  - Session config (~/.ist/sesh/configs/{name}.json)
  - Session prompts (~/.ist/prompts/sessions/{name}/)
  - Session logs (~/.ist/logs/{name}/)
  - Active session file (~/.ist/sessions/{name}.json)
  - Logs metadata (updates name field)
  - Terminal session (ist--{name}; tmux or ConPTY)

Examples:
  isesh rename old-session new-session
`)
  .action(async (oldName, newName) => {
    process.exit(await session.handleRename(oldName, newName));
  });

// ============================================
// Prompt Commands
// ============================================

const promptCmd = program
  .command('prompt')
  .description(
    'Prompt template management\n\n' +
      '  Scopes:\n' +
      '    global   ~/.ist/prompts/global/           Shared across all sessions\n' +
      '    profile  ~/.ist/prompts/profiles/<name>/   Tied to a profile (e.g. qa-analyzer)\n' +
      '    session  ~/.ist/prompts/sessions/<id>/     Tied to a specific session\n\n' +
      '  Fallback order (show command without --scope):\n' +
      '    session -> profile -> global\n\n' +
      '  Examples:\n' +
      '    isesh prompt list                          List global prompts\n' +
      '    isesh prompt list --scope profile -p qa-analyzer\n' +
      '    isesh prompt list -v                       List all scopes (merged)\n' +
      '    isesh prompt show infra                    Show with fallback resolution\n' +
      '    isesh prompt show infra --scope session    Show from session scope only'
  );

promptCmd
  .command('list')
  .description('List all prompts (use -v to show merged view across all scopes)')
  .option('--scope <scope>', 'Prompt scope: session, profile, global', 'global')
  .option('-s, --session <name>', 'Session ID (for session scope)')
  .option('-p, --profile <name>', 'Profile ID (for profile scope)')
  .option('-v, --verbose', 'Verbose output')
  .action(async (options) => {
    process.exit(await prompt.handlePrompt('list', undefined, options));
  });

promptCmd
  .command('show <name>')
  .description('Show prompt content (without --scope, uses fallback: session -> profile -> global)')
  .option('--scope <scope>', 'Prompt scope: session, profile, global', 'global')
  .option('-s, --session <name>', 'Session ID (for session scope)')
  .option('-p, --profile <name>', 'Profile ID (for profile scope)')
  .option('--raw', 'Show raw content without variable substitution')
  .action(async (name, options) => {
    process.exit(await prompt.handlePrompt('show', name, options));
  });

promptCmd
  .command('add <name>')
  .description('Add new prompt (pipe content via stdin)')
  .option('--scope <scope>', 'Prompt scope: session, profile, global', 'global')
  .option('-s, --session <name>', 'Session ID (for session scope)')
  .option('-p, --profile <name>', 'Profile ID (for profile scope)')
  .action(async (name, options) => {
    process.exit(await prompt.handlePrompt('add', name, options));
  });

promptCmd
  .command('delete <name>')
  .description('Delete prompt')
  .option('--scope <scope>', 'Prompt scope: session, profile, global', 'global')
  .option('-s, --session <name>', 'Session ID (for session scope)')
  .option('-p, --profile <name>', 'Profile ID (for profile scope)')
  .action(async (name, options) => {
    process.exit(await prompt.handlePrompt('delete', name, options));
  });

// ============================================
// Profile Commands (from @ist/loggable-core)
// ============================================

const profileCmd = program
  .command('profile')
  .description('Profile management commands');

profileCmd
  .command('list')
  .description('List all profiles')
  .action(() => {
    const registry = new FileSystemRegistry();
    const profiles = registry.listProfiles();
    if (profiles.length === 0) {
      console.log('No profiles found');
    } else {
      console.log('Profiles:');
      profiles.forEach((name) => console.log(`  - ${name}`));
    }
  });

profileCmd
  .command('show <name>')
  .description('Show profile details')
  .action((name) => {
    const registry = new FileSystemRegistry();
    const profile = registry.loadProfile(name);
    if (!profile) {
      console.error(`Profile not found: ${name}`);
      process.exit(1);
    }
    console.log(`Profile: ${profile.name}`);
    console.log('─'.repeat(40));
    if (profile.systemPrompt) {
      const truncated = profile.systemPrompt.length > 100
        ? profile.systemPrompt.slice(0, 100) + '...'
        : profile.systemPrompt;
      console.log(`  System Prompt: ${truncated}`);
    }
    if (profile.permissionMode) {
      console.log(`  Permission Mode: ${profile.permissionMode}`);
    }
    if (profile.allowedTools?.length) {
      console.log(`  Allowed Tools: ${profile.allowedTools.join(', ')}`);
    }
  });

profileCmd
  .command('create <name>')
  .description('Create a new profile')
  .option('-s, --system-prompt <prompt>', 'System prompt')
  .action((name, options) => {
    const registry = new FileSystemRegistry();
    const existing = registry.loadProfile(name);
    if (existing) {
      console.error(`Profile already exists: ${name}`);
      process.exit(1);
    }
    const profile: Profile = {
      name,
      systemPrompt: options.systemPrompt,
    };
    registry.saveProfile(profile);
    console.log(`Created profile: ${name}`);
  });

profileCmd
  .command('delete <name>')
  .description('Delete a profile')
  .action((name) => {
    const registry = new FileSystemRegistry();
    const existing = registry.loadProfile(name);
    if (!existing) {
      console.error(`Profile not found: ${name}`);
      process.exit(1);
    }
    registry.deleteProfile(name);
    console.log(`Deleted profile: ${name}`);
  });

// ============================================
// Auth Commands
// ============================================
// sesh does NOT depend on @ist/cli-auth. Credential lifecycle (login/logout =
// the single writer) is delegated to the IST auth CLI (@microwiseai/cli-auth).
// Read-side (whoami/status) follows the auth-credential-schema contract with a
// lightweight, sync, local reader — no heavy auth dependency, no credential writes.

interface IstCredentials {
  uid: string;
  token: string; // IST JWT — the only transport token
  username: string;
  apiUrl?: string;
  savedAt?: number;
}

// Read the canonical credential file, if present.
function readCredentialsFile(): IstCredentials | null {
  try {
    const raw = fs.readFileSync(path.join(os.homedir(), '.ist', 'credentials.json'), 'utf-8');
    const creds = JSON.parse(raw);
    return creds && typeof creds.token === 'string' ? creds : null;
  } catch {
    return null;
  }
}

// Contract reader (auth-credential-schema resolution order):
//   1. env IST_SESSION_TOKEN (highest-priority token source)
//   2. canonical ~/.ist/credentials.json:.token
// When the env token is set, it is authoritative as the transport token; any
// username/uid is taken from the file for display, else labelled '(env)'.
function readIstCredentials(): IstCredentials | null {
  const file = readCredentialsFile();
  const envToken = process.env.IST_SESSION_TOKEN;
  if (envToken) {
    return {
      uid: file?.uid ?? '(env)',
      token: envToken,
      username: file?.username ?? '(env)',
      apiUrl: file?.apiUrl,
      savedAt: file?.savedAt,
    };
  }
  return file;
}

// Local, sync expiry check: decode JWT payload.exp only (NOT a network verify).
// Authoritative verification happens server-side at point of use (identity-api).
function isJwtExpired(token: string): boolean {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf-8'));
    return typeof payload.exp === 'number' ? Date.now() >= payload.exp * 1000 : false;
  } catch {
    return true; // undecodable token = treat as invalid
  }
}

const authCmd = program
  .command('auth')
  .description('Authentication management');

authCmd
  .command('login')
  .description('Login with the IST auth CLI')
  .action(() => {
    console.log('Login uses the IST auth CLI. Run: ist login  (install if needed: npm i -g @microwiseai/cli-auth)');
  });

authCmd
  .command('logout')
  .description('Logout with the IST auth CLI')
  .action(() => {
    console.log('Logout uses the IST auth CLI. Run: ist logout  (install if needed: npm i -g @microwiseai/cli-auth)');
  });

authCmd
  .command('whoami')
  .description('Show current authenticated user')
  .option('--json', 'Output in JSON format')
  .action((options) => {
    const creds = readIstCredentials();
    if (options.json) {
      console.log(JSON.stringify(creds, null, 2));
    } else if (creds) {
      // v2 stores no PII: show username/uid (was email/displayName).
      console.log(`Logged in as: ${creds.username}`);
      console.log(`uid: ${creds.uid}`);
      if (isJwtExpired(creds.token)) console.log('⚠️  Session expired. Run: ist login');
    } else {
      console.log('Not logged in. Run: ist login');
    }
  });

authCmd
  .command('status')
  .description('Check authentication status')
  .action(() => {
    const creds = readIstCredentials();
    if (!creds) {
      console.log('❌ Not authenticated');
      process.exit(1);
    }
    if (isJwtExpired(creds.token)) {
      console.log('⚠️  Credentials expired. Run: ist login');
      process.exit(1);
    }
    console.log('✅ Authenticated');
  });

// ============================================
// Supervisor Commands (ConPTY control plane, F8)
// ============================================

const supervisorCmd = program
  .command('supervisor')
  .description('Manage the terminal supervisor (ConPTY control plane, Windows)');

supervisorCmd
  .command('shutdown')
  .description('Shut down the terminal supervisor (default: control plane only, sessions survive)')
  .option('-s, --scope <scope>', "'control' (restart router, keep sessions) or 'all' (kill every session and stop)", 'control')
  .option('-y, --yes', "Skip the confirmation for --scope all")
  .option('--timeout <ms>', 'Call timeout in milliseconds')
  .addHelpText('after', `
Scopes:
  control  Restart the supervisor's router; running sessions keep running (default).
  all      Kill EVERY session of the shared supervisor (all namespaces), then stop it.
           Requires --yes (or answering "y" on an interactive terminal).

Does nothing (exit 0) when no supervisor is running; never starts one.

Examples:
  isesh supervisor shutdown
  isesh supervisor shutdown --scope all --yes
`)
  .action(async (options) => {
    process.exit(await handleSupervisorShutdown(options));
  });

// ============================================
// Passthrough Commands (to ilogsession)
// ============================================

program
  .command('attach <name>')
  .description('Attach to session (passthrough to loggable)')
  .allowUnknownOption()
  .action(async (name, _options, command) => {
    const exitCode = await passthrough(['attach', name, ...command.args]);
    process.exit(exitCode);
  });

program
  .command('stop <name>')
  .description('Stop session (passthrough to loggable)')
  .allowUnknownOption()
  .action(async (name, _options, command) => {
    const exitCode = await passthrough(['stop', name, ...command.args]);
    process.exit(exitCode);
  });

program
  .command('kill <name>')
  .description('Kill session (passthrough to loggable)')
  .allowUnknownOption()
  .action(async (name, _options, command) => {
    const exitCode = await passthrough(['kill', name, ...command.args]);
    process.exit(exitCode);
  });

// ============================================
// CLI Export and Main
// ============================================

/**
 * Run CLI with provided arguments
 * Exported for ist integration
 */
export async function run(args: string[]): Promise<number> {
  try {
    // Check for passthrough commands first (for unknown commands)
    // Skip options (starting with -) - let commander handle them
    const command = args[0];
    if (command && !command.startsWith('-') && !program.commands.find((c) => c.name() === command)) {
      // Unknown command - passthrough to loggable
      return passthrough(args);
    }

    await program.parseAsync(['node', 'isesh', ...args]);
    return 0;
  } catch (error) {
    if (error instanceof Error) {
      console.error('Error:', error.message);
    }
    return 1;
  }
}

/**
 * Main entry point
 */
/**
 * Wait until everything already written to `stream` has been handed to the OS.
 * When stdout is a pipe, writes are async: calling process.exit() right after a large
 * write (e.g. `isesh list -j` ≈ 600KB) truncated the output at the 64KB pipe buffer.
 */
export function flushStream(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    if (stream.writableLength === 0 || stream.destroyed) return resolve();
    stream.write('', () => resolve());
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const exitCode = await run(args);
  await Promise.all([flushStream(process.stdout), flushStream(process.stderr)]);
  process.exit(exitCode);
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
