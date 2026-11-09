/**
 * `isesh supervisor shutdown` — stop the ConPTY supervisor (control plane) from the CLI (F8).
 *
 * Wraps `ConPtyCore.shutdownSupervisor()` from `@ist/terminal-backend/conpty` (0.5.2+):
 *   - scope 'control' (default): only the router restarts; running sessions survive (upgrade path).
 *   - scope 'all': EVERY session of the shared supervisor (all namespaces) is killed, then the
 *     router + watchdog exit. Destructive → needs `--yes` (or an interactive "y" on a TTY).
 * The backend never starts a supervisor for this call: none running → "not running", exit 0.
 * The supervisor exists on Windows (ConPTY); on tmux hosts it is normally absent.
 */

export type SupervisorShutdownScope = 'control' | 'all';

/** Mirror of terminal-backend's ShutdownSupervisorResult (kept local: the backend is ESM-only). */
export interface ShutdownResult {
  scope: SupervisorShutdownScope;
  running: boolean;
  killed?: string[];
  killedOther?: number;
}

/** The slice of ConPtyCore this command uses (injectable for tests). */
export interface SupervisorCore {
  shutdownSupervisor(opts?: { scope?: SupervisorShutdownScope; timeoutMs?: number }): Promise<ShutdownResult>;
  dispose(): Promise<void>;
}

export interface SupervisorShutdownOptions {
  scope?: string;
  yes?: boolean;
  timeout?: string;
}

export interface SupervisorDeps {
  createCore: () => Promise<SupervisorCore>;
  /** Ask the user (TTY only). Resolves true on "y"/"yes". */
  confirm: (question: string) => Promise<boolean>;
  isTTY: boolean;
  log: (msg: string) => void;
  error: (msg: string) => void;
}

async function defaultCreateCore(): Promise<SupervisorCore> {
  const mod = (await import('@ist/terminal-backend/conpty')) as unknown as {
    ConPtyCore: new () => SupervisorCore;
  };
  return new mod.ConPtyCore();
}

async function defaultConfirm(question: string): Promise<boolean> {
  const readline = await import('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((resolve) => rl.question(question, resolve));
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

export function defaultSupervisorDeps(): SupervisorDeps {
  return {
    createCore: defaultCreateCore,
    confirm: defaultConfirm,
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    log: (m) => console.log(m),
    error: (m) => console.error(m),
  };
}

export async function handleSupervisorShutdown(
  options: SupervisorShutdownOptions,
  deps: SupervisorDeps = defaultSupervisorDeps()
): Promise<number> {
  const scope = (options.scope ?? 'control') as SupervisorShutdownScope;
  if (scope !== 'control' && scope !== 'all') {
    deps.error(`Error: --scope must be 'control' or 'all' (got '${options.scope}')`);
    return 1;
  }

  let timeoutMs: number | undefined;
  if (options.timeout !== undefined) {
    timeoutMs = Number(options.timeout);
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      deps.error(`Error: --timeout must be a positive integer (ms), got '${options.timeout}'`);
      return 1;
    }
  }

  if (scope === 'all' && !options.yes) {
    if (!deps.isTTY) {
      deps.error(
        "Error: --scope all kills EVERY terminal session of the supervisor. Re-run with --yes to confirm."
      );
      return 1;
    }
    const ok = await deps.confirm(
      'This kills EVERY terminal session of the supervisor (all namespaces) and stops it. Continue? [y/N] '
    );
    if (!ok) {
      deps.log('Aborted.');
      return 1;
    }
  }

  let core: SupervisorCore;
  try {
    core = await deps.createCore();
  } catch (e) {
    deps.error(`Error: terminal backend unavailable: ${(e as Error).message}`);
    return 1;
  }

  try {
    const result = await core.shutdownSupervisor({ scope, ...(timeoutMs ? { timeoutMs } : {}) });
    if (!result.running) {
      deps.log('Supervisor is not running (nothing to shut down).');
      return 0;
    }
    if (result.scope === 'control') {
      deps.log('Supervisor control plane restarted (sessions kept running).');
    } else {
      const killed = result.killed ?? [];
      deps.log(`Supervisor shut down. Killed ${killed.length} session(s)${killed.length ? `: ${killed.join(', ')}` : ''}.`);
      if (result.killedOther) deps.log(`Also killed ${result.killedOther} session(s) in other namespaces.`);
    }
    return 0;
  } catch (e) {
    deps.error(`Error: supervisor shutdown failed: ${(e as Error).message}`);
    return 1;
  } finally {
    // Cleanup only: the shutdown result (or its error) is already reported, and after a shutdown
    // the wire is normally gone, so a dispose failure must not change the exit code.
    // ISESH_DEBUG=1 shows it.
    await core.dispose().catch((e: unknown) => {
      if (process.env.ISESH_DEBUG) deps.error(`[debug] supervisor dispose failed: ${(e as Error)?.message ?? e}`);
    });
  }
}
