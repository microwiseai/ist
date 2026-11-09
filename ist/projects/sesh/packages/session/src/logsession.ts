/**
 * @ist/sesh-session - loggable integration
 * Handles session start and tmux session management using @ist/loggable library
 */

import {
  LoggableSession,
  createRegistryFromWorkspace,
  tmuxSessionExists,
} from '@ist/loggable-core';
import { pickBackend, TerminalCommandError, isDaemonUnreachable } from '@ist/terminal-backend';
import { SessionConfig } from '@ist/sesh-core';
import { setProcessTitle, resetTerminalTabTitle } from '@ist/terminal-display';
import { injectSystemPrompt } from '@ist/cli-prompt-inject';
import { eventLog } from '@ist/messenger-events';
import { stripParentCliMarkers } from './parent-cli-env';

function eventLogReason(error: unknown): string {
  try {
    return eventLog.reasonOf(error);
  } catch {
    return 'error:unknown';
  }
}

/**
 * Human-intervention marker in the messenger event log (switchboard R6).
 * Best-effort and silent: never throws, never awaited on the attach path, never writes to
 * stdout/stderr (the attach screen must stay clean). Only the session name, time and duration
 * are recorded — no screen content or keystrokes.
 */
function logAttachEvent(
  event: 'attach.start' | 'attach.end',
  name: string,
  extra: { durationMs?: number; reason?: string } = {}
): void {
  try {
    const { reason, ...fields } = extra;
    void eventLog
      .scope(
        { event, via: 'cli', caller: 'isesh', from: 'human:attach', to: name, ...fields },
        (rec) => {
          if (reason) rec.fail(reason);
        }
      )
      .catch(() => {});
  } catch {
    /* ignore — logging must never affect attach */
  }
}

/** Options for starting a session */
export interface StartSessionOptions {
  detach?: boolean;
  cli?: string;  // CliType - supports claude, cursor, codex, gemini
  /**
   * Session-local env injected at CREATE time (mechanism A — `isesh start --env-var KEY=VAL`).
   * Already hygiene-filtered by the caller (handleStart). Passed straight to LoggableSession.start
   * → `new-session -e`. No global set-environment (no cross-session leak / race).
   */
  envVars?: Record<string, string>;
}

/**
 * Start a session using @ist/loggable LoggableSession
 * @param config Session configuration
 * @param options Start options
 * @returns Exit code (0 for success)
 */
export async function startSession(
  config: SessionConfig,
  options: StartSessionOptions = {}
): Promise<number> {
  // Use option cli, fallback to config cli
  const cliType = options.cli || config.cli || 'claude';

  // Set process title via @ist/terminal-display
  setProcessTitle(config.name, cliType);

  // Create registry from workspace config
  const registry = createRegistryFromWorkspace();

  // Load profile if specified
  const profile = config.profile
    ? registry.loadProfile(config.profile) || undefined
    : undefined;

  // Create and start session
  const session = new LoggableSession(config.name, registry);

  // Change to workspace directory if specified
  if (config.workspace) {
    process.chdir(config.workspace);
  }

  // Keep the calling AI CLI's session markers (CLAUDECODE, CLAUDE_CODE_CHILD_SESSION, …) out of the
  // new session: the ConPTY client env and a cold-started tmux server both copy process.env.
  // Restored once start() returns (see parent-cli-env.ts). Limit: a tmux server that is already
  // running keeps whatever its global env holds (follow-up: a create-time unsetEnv upstream).
  // NOT reentrant: this mutates the process-global env across an await, so a long-lived host must
  // not run overlapping startSession() calls (the isesh CLI starts one session per process).
  const parentMarkers = stripParentCliMarkers();
  if (process.env.ISESH_DEBUG && parentMarkers.removed.length > 0) {
    console.error(`[debug] parent CLI env markers not passed on: ${parentMarkers.removed.join(', ')}`);
  }

  try {
    try {
      await session.start({
        detach: options.detach,
        cliType,
        profile,
        envVars: options.envVars,
      });
    } finally {
      parentMarkers.restore();
    }

    // Inject system prompt after session start (detach mode only)
    if (options.detach && profile?.systemPrompt) {
      try {
        const result = await injectSystemPrompt({
          tmuxSession: `ist--${config.name}`,
          cliType,
          systemPrompt: profile.systemPrompt,
          sessionName: config.name,
        });
        if (result.success && !result.skipped) {
          console.log('[prompt-inject] System prompt injected');
        }
      } catch (err) {
        console.warn('[prompt-inject] Warning:', err);
      }
    }

    return 0;
  } catch (error) {
    console.error(
      'Error:',
      error instanceof Error ? error.message : String(error)
    );
    return 1;
  } finally {
    // The interactive `tmux attach` inside session.start() pushes an OSC title
    // (the session name) to the OUTER terminal. Once start() returns — because
    // the user detached (Ctrl-b d) or the session exited — reset the tab title
    // so terminals that mirror the last escape sequence (e.g. VSCode's
    // `terminal.integrated.tabs.title = ${sequence}`) fall back to the shell/
    // process name instead of keeping the stale session name. Harmless in
    // detach (-d) mode, where control returns to the shell immediately.
    resetTerminalTabTitle();
  }
}

/**
 * READ-path backend (M10, owner decision 2026-11-04): a read never starts the ConPTY supervisor.
 * `autoStartDaemon:false` → no daemon on the pipe = connect fails = "no session". One instance per
 * process (the per-session fallback reuses one daemon connection). terminal-backend >=0.5.3 does
 * not cache a failed connect, so a "no daemon" read keeps the instance and the next read dials
 * again by itself. Any OTHER failure drops it: the backend keeps a connected engine for the life of
 * the instance, and a broken/dead connection must not be reused by the next read (e.g. the
 * per-session fallback after a null snapshot). tmux has no daemon to start; prefix '' because
 * names are already qualified (`ist--{name}`).
 */
let _readBackend: ReturnType<typeof pickBackend> | undefined;
function readBackend(): ReturnType<typeof pickBackend> {
  if (!_readBackend) {
    _readBackend = pickBackend({ tmux: { prefix: '' }, conpty: { prefix: '', autoStartDaemon: false } });
  }
  return _readBackend;
}

/** After a failed read: drop the cached read backend unless it was "no daemon"; log under ISESH_DEBUG. */
function readFailed(op: string, err: unknown): void {
  if (!isNoDaemonError(err)) _readBackend = undefined;
  if (process.env.ISESH_DEBUG) {
    console.error(`[debug] ${op}: ${(err as Error)?.message ?? String(err)}`);
  }
}

/**
 * A backend error that means "no supervisor running" (→ no sessions). Delegates to
 * terminal-backend's {@link isDaemonUnreachable} (the SSOT for that classification); kept as a
 * public export for compatibility.
 */
export function isNoDaemonError(err: unknown): boolean {
  return isDaemonUnreachable(err);
}

/**
 * Check if a terminal session `ist--{name}` is running. READ path — never starts a supervisor.
 * - tmux (Linux/mac): loggable-core's `has-session -t =ist--{name}` (argv unchanged; tmux
 *   has-session never starts a server).
 * - ConPTY (win32): no-spawn read backend. No supervisor listening → false (= no session). Any
 *   other failure (timeout, protocol error, …) is rethrown, as before: a live session must not be
 *   reported stopped (delete would remove its config, stop/attach would say "not running").
 *   (loggable-core's tmuxSessionExists uses a backend with the ConPTY default autoStartDaemon:true,
 *   which booted the supervisor from `isesh list`/stop/attach/delete — win-dev e2e, sesh 0.11.0.)
 * @param name Session name
 * @returns True if the session exists
 */
export async function isTmuxSessionRunning(name: string): Promise<boolean> {
  const tmuxName = `ist--${name}`;
  if (process.platform !== 'win32') return tmuxSessionExists(tmuxName);
  try {
    return await readBackend().hasSession({ session: tmuxName });
  } catch (e) {
    readFailed('isTmuxSessionRunning', e);
    if (isNoDaemonError(e)) return false;
    throw e;
  }
}

/**
 * Batched liveness snapshot: the set of sesh session names (without the `ist--` prefix) that have
 * a live terminal-backend session right now.
 *
 * One `tmux list-sessions` (or one ConPTY daemon `list`) instead of one `has-session` spawn per
 * session — `isesh list` over ~3.5k configs went from ~40s to well under a second with this.
 * Returns null when the backend cannot be queried, so callers can fall back to per-session
 * {@link isTmuxSessionRunning}. Error policy (listSessions throwOnError):
 *   - no tmux server / stale socket → backend returns [] → empty Set (correctly "nothing running")
 *   - tmux binary missing (ENOENT) → empty Set (nothing can be running; a per-session fallback would
 *     only spawn a failing tmux once per config)
 *   - ConPTY supervisor not running (no daemon on the pipe) → empty Set; never started (M10)
 *   - any other failure (socket permission, output overflow, killed, …) → null → fallback
 *     (the fallback is the no-spawn {@link isTmuxSessionRunning} too)
 */
export async function getRunningSessionNames(): Promise<Set<string> | null> {
  try {
    const live = await readBackend().listSessions({ throwOnError: true });
    const names = new Set<string>();
    for (const s of live) {
      if (s.name.startsWith('ist--')) names.add(s.name.slice('ist--'.length));
    }
    return names;
  } catch (e) {
    readFailed('getRunningSessionNames', e);
    if (e instanceof TerminalCommandError && e.code === 'ENOENT') return new Set();
    if (isNoDaemonError(e)) return new Set();
    return null;
  }
}

/**
 * Attach to a session
 * @param name Session name
 * @returns Exit code (0 for success)
 */
export async function attachSession(name: string): Promise<number> {
  // Check if tmux session is running first
  const isRunning = await isTmuxSessionRunning(name);
  if (!isRunning) {
    console.error(`Session '${name}' is not running.`);
    console.error('');
    console.error('To start the session:');
    console.error(`  isesh start ${name}`);
    return 1;
  }

  const registry = createRegistryFromWorkspace();
  const session = new LoggableSession(name, registry);

  // Set process title
  const activeSession = registry.loadActiveSession(name);
  const cliType = activeSession?.cliType || 'claude';
  setProcessTitle(name, cliType);

  // Fire-and-forget: the line is flushed on a microtask, well before the async attach path
  // reaches the interactive `tmux attach` spawn. Not awaited, so it cannot delay attach.
  logAttachEvent('attach.start', name);
  const attachStartedAt = Date.now();
  let attachError: string | undefined;

  try {
    await session.attach();
    return 0;
  } catch (error) {
    attachError = eventLogReason(error);
    console.error(
      'Error:',
      error instanceof Error ? error.message : String(error)
    );
    return 1;
  } finally {
    logAttachEvent('attach.end', name, {
      durationMs: Date.now() - attachStartedAt,
      reason: attachError,
    });
    // attach() blocks on an interactive `tmux attach` that set the outer tab
    // title to the session name. On return (detach or session exit) restore the
    // tab title so ${sequence}-based terminals fall back to the shell name.
    resetTerminalTabTitle();
  }
}

/**
 * Stop a session
 * @param name Session name
 * @returns Exit code (0 for success)
 */
export async function stopSession(name: string): Promise<number> {
  // Check if tmux session is running first
  const isRunning = await isTmuxSessionRunning(name);
  if (!isRunning) {
    console.error(`Session '${name}' is not running.`);
    return 1;
  }

  const registry = createRegistryFromWorkspace();
  const session = new LoggableSession(name, registry);

  try {
    await session.stop();
    return 0;
  } catch (error) {
    console.error(
      'Error:',
      error instanceof Error ? error.message : String(error)
    );
    return 1;
  }
}

/**
 * Passthrough command to loggable
 * @param args Command arguments (e.g., ['attach', 'my-session'])
 * @returns Exit code (0 for success)
 */
export async function passthrough(args: string[]): Promise<number> {
  const command = args[0];
  const name = args[1];

  if (!name) {
    console.error(`Error: Missing session name for '${command}' command`);
    return 1;
  }

  switch (command) {
    case 'attach':
      return attachSession(name);

    case 'stop':
    case 'kill':
      return stopSession(name);

    default:
      console.error(`Error: Unknown passthrough command: ${command}`);
      return 1;
  }
}
