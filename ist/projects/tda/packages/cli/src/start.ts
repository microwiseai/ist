/**
 * `itda start` — create + launch a tda-manager / tda-worker session in one step.
 *
 * Launch is delegated to `isesh start -d` (shell-out) so the result is the same code path
 * managers use by hand (`isesh start -p tda-worker -w <repo> -d`): workspace / CLI preflight,
 * rollback of a freshly created config on failure, env-var hygiene, tmux launch.
 * `createSession` from @ist/sesh-session only writes config.json and never launches.
 *
 * Every session itda launches gets `--env-var ITDA_SESSION=<name>` (tmux `new-session -e`
 * → the pane's root CLI and its children inherit it). `IST_*` is reserved by sesh
 * env-hygiene, hence the `ITDA_` prefix. Caller resolution lives in caller.ts.
 *
 * All I/O is injected (StartDeps) so planning and execution are unit-testable; cli.ts only
 * wires real implementations and prints.
 */

import * as path from "path";
import { CallerClass, ITDA_SESSION_ENV, MANAGER_PROFILE } from "./caller";
import type { RecordedManager } from "./state";

export { ITDA_SESSION_ENV, MANAGER_PROFILE };
export type { RecordedManager };
export const WORKER_PROFILE = "tda-worker";

export interface SessionLookup {
  profile?: string;
  workspace?: string;
}

export type GetSessionFn = (name: string) => SessionLookup | null | undefined;

export interface StartOptions {
  workspace?: string;
  workerOf?: string;
  /** Explicitly create a tda-manager (required to create one from inside a manager). */
  manager?: boolean;
  /** CLI type passed through to `isesh start --cli` (claude, cursor, codex, ...). */
  cli?: string;
}

/** Read-only lookups used for planning. */
export interface PlanDeps {
  getSession: GetSessionFn;
  /** Lazily classify the caller; only invoked when neither --manager nor --worker-of is given. */
  classifyCaller: () => CallerClass;
  /** istate `manager` recorded for a session (session scope); `unreadable` must fail closed. */
  getRecordedManager: (name: string) => RecordedManager;
}

export type StartPlan =
  | {
      ok: true;
      role: "manager" | "worker";
      name: string;
      profile: string;
      workspace: string;
      manager?: string;
      /** How the manager was chosen (worker only). */
      managerSource?: "flag" | "caller";
      /** Session config already exists (restart, not create). */
      existing: boolean;
      /** Worker only: write istate `manager` after launch. */
      recordManager: boolean;
      /** Restart only: the stored config has no profile, so pass -p to fill it in. */
      fillProfile: boolean;
      /** `--cli` pass-through. */
      cli?: string;
    }
  | { ok: false; error: string };

type OkPlan = Extract<StartPlan, { ok: true }>;

/**
 * Decide what to launch. Rules:
 * - `--manager` + `--worker-of`      → error.
 * - `--manager -w <path>`            → manager (explicit; the only way to create one from a manager).
 * - `--worker-of <mgr> [-w <repo>]`  → worker of that manager; `-w` overrides the inherited workspace.
 * - `-w <path>` only, by caller:
 *     (A) tda-manager session   → worker of the caller, workspace = <path>
 *     (B) outside sesh sessions → manager (owner terminal)
 *     (C) anything else         → error (fail-closed)
 * - no flags: tda-manager caller → worker (inherits manager workspace); otherwise error.
 *
 * Existing session config (restart) keeps what is stored:
 * - profile must match the requested role; an empty stored profile is filled in (-p);
 * - workspace = stored workspace; an explicit `-w` that differs (after path.resolve) is an error;
 * - worker: a recorded istate `manager` that differs from the requested one is an error
 *   (with a reassign hint if that manager was deleted); the same value is left untouched;
 *   none recorded → recorded now; unreadable istate → error (fail-closed).
 */
export function planStart(name: string, opts: StartOptions, deps: PlanDeps): StartPlan {
  if (!name || !name.trim()) return { ok: false, error: "Session name is required" };
  if (opts.manager && opts.workerOf) {
    return { ok: false, error: "Cannot use both --manager and --worker-of" };
  }

  const existingCfg = deps.getSession(name) ?? undefined;
  const isExistingManager = existingCfg?.profile === MANAGER_PROFILE;
  const restartManagerHint = isExistingManager ? ` To restart the existing manager ${name}, pass --manager.` : "";

  let role: "manager" | "worker";
  let manager: string | undefined;
  let managerSource: "flag" | "caller" | undefined;

  if (opts.manager) {
    if (!opts.workspace && !existingCfg) return { ok: false, error: "--manager requires -w <path>" };
    role = "manager";
  } else if (opts.workerOf) {
    role = "worker";
    manager = opts.workerOf;
    managerSource = "flag";
  } else {
    const caller = deps.classifyCaller();
    if (caller.kind === "manager") {
      role = "worker";
      manager = caller.manager;
      managerSource = "caller";
    } else if (caller.kind === "outside" && opts.workspace) {
      role = "manager";
    } else if (caller.kind === "outside") {
      return {
        ok: false,
        error: `Not called from a tda-manager session (${caller.detail}). Pass --worker-of <manager>, or -w <path> to create a tda-manager.${restartManagerHint}`,
      };
    } else {
      return {
        ok: false,
        error: `Cannot determine the calling manager: ${caller.detail}. Pass --worker-of <manager> (or --manager -w <path> to create a tda-manager).${restartManagerHint}`,
      };
    }
  }

  if (role === "worker" && manager === name) {
    return { ok: false, error: `A session cannot be a worker of itself: ${name}` };
  }

  const profile = role === "manager" ? MANAGER_PROFILE : WORKER_PROFILE;

  if (role === "worker") {
    const mgrCfg = deps.getSession(manager!);
    if (!mgrCfg) return { ok: false, error: `Manager session not found: ${manager}` };
    if (mgrCfg.profile !== MANAGER_PROFILE) {
      return {
        ok: false,
        error: `Session ${manager} is profile '${mgrCfg.profile ?? "(none)"}', not ${MANAGER_PROFILE}`,
      };
    }
  }

  // ── restart of an existing session: keep stored workspace / manager ──
  if (existingCfg) {
    if (existingCfg.profile && existingCfg.profile !== profile) {
      return {
        ok: false,
        error: `Session ${name} already exists with profile '${existingCfg.profile}' (requested ${profile}).${restartManagerHint}`,
      };
    }
    const stored = existingCfg.workspace;
    if (opts.workspace && stored && path.resolve(opts.workspace) !== path.resolve(stored)) {
      return {
        ok: false,
        error: `Session ${name} already exists with workspace '${stored}' (requested '${opts.workspace}'). Restart without -w, or change it with: isesh set ${name} workspace <path>`,
      };
    }
    const workspace = stored ?? opts.workspace;
    if (!workspace) return { ok: false, error: `Session ${name} has no stored workspace; pass -w <path>` };

    let recordManager = false;
    if (role === "worker") {
      const rec = deps.getRecordedManager(name);
      if (rec.kind === "unreadable") {
        return {
          ok: false,
          error: `Cannot read the recorded manager of ${name} (${rec.error}); refusing to restart (fail-closed). Check it with: istate get manager --session ${name}`,
        };
      }
      if (rec.kind === "value" && rec.manager !== manager) {
        const gone = !deps.getSession(rec.manager);
        return {
          ok: false,
          error: gone
            ? `Session ${name} is recorded as a worker of '${rec.manager}', which no longer exists. Reassign it, then retry: istate set manager ${manager} --session ${name}`
            : `Session ${name} is recorded as a worker of '${rec.manager}', not '${manager}'. Restart it from '${rec.manager}' or pass --worker-of ${rec.manager}.`,
        };
      }
      recordManager = rec.kind === "none";
    }
    return {
      ok: true,
      role,
      name,
      profile,
      workspace,
      manager,
      managerSource,
      existing: true,
      recordManager,
      fillProfile: !existingCfg.profile,
      cli: opts.cli,
    };
  }

  // ── new session ──
  let workspace = opts.workspace;
  if (role === "worker" && !workspace) {
    workspace = deps.getSession(manager!)!.workspace;
    if (!workspace) return { ok: false, error: `Manager ${manager} has no workspace; pass -w <repo>` };
  }
  return {
    ok: true,
    role,
    name,
    profile,
    workspace: workspace!,
    manager,
    managerSource,
    existing: false,
    recordManager: role === "worker",
    fillProfile: false,
    cli: opts.cli,
  };
}

/**
 * argv for `isesh start`.
 * New session: identical to the manual `isesh start <name> -p <profile> -w <ws> -d`.
 * Restart: name only (plus -d and the env var), so isesh never merges -w into the stored
 * config; `-p` only when the stored profile is empty (fillProfile).
 * `--cli` is passed through verbatim when given (isesh validates it).
 */
export function buildIseshStartArgs(plan: {
  name: string;
  profile: string;
  workspace: string;
  existing?: boolean;
  fillProfile?: boolean;
  cli?: string;
}): string[] {
  const tail = [...(plan.cli ? ["--cli", plan.cli] : []), "--env-var", `${ITDA_SESSION_ENV}=${plan.name}`];
  if (plan.existing) {
    return ["start", plan.name, "-d", ...(plan.fillProfile ? ["-p", plan.profile] : []), ...tail];
  }
  return ["start", plan.name, "-d", "-p", plan.profile, "-w", plan.workspace, ...tail];
}

/** argv for recording worker ownership — identical to the manual `istate set manager <mgr> --session <w>`. */
export function buildIstateManagerArgs(worker: string, manager: string): string[] {
  return ["set", "manager", manager, "--session", worker];
}

// ─── execution ─────────────────────────────────────────────

export interface ProcResult {
  status: number | null;
  error?: Error;
}

export interface StartDeps extends PlanDeps {
  /** Is the session's tmux session currently running? */
  isRunning: (name: string) => boolean;
  /** Run `isesh <args>` (stdio inherited by the real implementation). */
  spawnIsesh: (args: string[]) => ProcResult;
  /** Run `istate set manager <manager> --session <worker>`. */
  setManager: (worker: string, manager: string) => ProcResult;
}

export interface Message {
  stream: "stdout" | "stderr";
  text: string;
}

export interface StartResult {
  code: number;
  messages: Message[];
}

/**
 * Plan and launch. Returns the exit code and every message in order; `onMessage` (if given)
 * receives each message immediately so the caller can print it before isesh's own output.
 */
export function runStart(
  name: string,
  opts: StartOptions,
  deps: StartDeps,
  onMessage?: (m: Message) => void
): StartResult {
  const messages: Message[] = [];
  const emit = (stream: Message["stream"], text: string) => {
    const m = { stream, text };
    messages.push(m);
    onMessage?.(m);
  };
  const fail = (text: string, code = 1): StartResult => {
    emit("stderr", `Error: ${text}`);
    return { code, messages };
  };

  const plan = planStart(name, opts, deps);
  if (!plan.ok) return fail(plan.error);

  if (plan.existing && deps.isRunning(plan.name)) return fail(`Session already running: ${plan.name}`);

  emit("stdout", `${plan.existing ? "Restarting" : "Starting"} ${describe(plan)}`);

  const start = deps.spawnIsesh(buildIseshStartArgs(plan));
  if (start.error || start.status !== 0) {
    return fail(
      `isesh start failed${start.error ? `: ${start.error.message}` : ` (exit ${start.status})`}`,
      start.status || 1
    );
  }

  if (plan.role === "worker") {
    if (!plan.recordManager) {
      emit("stdout", `Manager unchanged: ${plan.name} → ${plan.manager}`);
    } else {
      const rec = deps.setManager(plan.name, plan.manager!);
      if (rec.error || rec.status !== 0) {
        const cause = rec.error ? rec.error.message : `exit ${rec.status}`;
        return fail(
          `session started, but recording manager failed (${cause}). Run: istate set manager ${plan.manager} --session ${plan.name}`
        );
      }
      emit("stdout", `Recorded manager: ${plan.name} → ${plan.manager}`);
    }
  }
  return { code: 0, messages };
}

function describe(plan: OkPlan): string {
  if (plan.role === "manager") return `tda-manager session: ${plan.name}`;
  const from = plan.managerSource === "caller" ? ", from caller" : "";
  return `tda-worker session: ${plan.name} (worker of ${plan.manager}${from})`;
}

// ─── `itda create` (deprecated alias) ─────────────────────

export const CREATE_DEPRECATION_WARNING =
  "Warning: `itda create` is deprecated; use `itda start` (it now also launches the session).";

/**
 * Map the old `itda create` flags onto `itda start` options, keeping the old meaning:
 * exactly one of -w (→ manager) / --worker-of (→ worker).
 */
export function mapCreateOptions(
  opts: { workspace?: string; workerOf?: string }
): { ok: true; options: StartOptions } | { ok: false; error: string } {
  if (opts.workspace && opts.workerOf) return { ok: false, error: "Cannot use both -w and --worker-of options" };
  if (!opts.workspace && !opts.workerOf) return { ok: false, error: "Must specify either -w <path> or --worker-of <parent>" };
  return opts.workspace
    ? { ok: true, options: { workspace: opts.workspace, manager: true } }
    : { ok: true, options: { workerOf: opts.workerOf } };
}

/** `itda create`: warning first, then the mapped `runStart` (or the mapping error). */
export function runCreate(
  name: string,
  opts: { workspace?: string; workerOf?: string },
  deps: StartDeps,
  onMessage?: (m: Message) => void
): StartResult {
  const warn: Message = { stream: "stderr", text: CREATE_DEPRECATION_WARNING };
  onMessage?.(warn);
  const mapped = mapCreateOptions(opts);
  if (!mapped.ok) {
    const err: Message = { stream: "stderr", text: `Error: ${mapped.error}` };
    onMessage?.(err);
    return { code: 1, messages: [warn, err] };
  }
  const r = runStart(name, mapped.options, deps, onMessage);
  return { code: r.code, messages: [warn, ...r.messages] };
}

// ─── ownership (tree / stop) ──────────────────────────────

/**
 * ownerOf over a RecordedManager: an unreadable istate record is reported via `warn`
 * (stderr in the CLI) and then treated as "none" (name-prefix fallback) for display/stop.
 */
export function ownerFromRecord(
  workerName: string,
  rec: RecordedManager,
  managerNames: string[],
  warn: (msg: string) => void
): string | undefined {
  if (rec.kind === "unreadable") {
    warn(`Warning: cannot read istate manager of ${workerName} (${rec.error}); falling back to name prefix`);
    return ownerOf(workerName, undefined, managerNames);
  }
  return ownerOf(workerName, rec.kind === "value" ? rec.manager : undefined, managerNames);
}

/**
 * Workers `itda stop <manager>` may stop. Unlike `tree`, an unreadable istate record is NOT
 * resolved by name prefix (stop is destructive): such a worker is skipped, with a warning
 * when its name prefix would have matched this manager.
 */
export function stopWorkerTargets(
  manager: string,
  workerNames: string[],
  managerNames: string[],
  readRecorded: (worker: string) => RecordedManager,
  warn: (msg: string) => void
): string[] {
  const out: string[] = [];
  for (const w of workerNames) {
    const rec = readRecorded(w);
    if (rec.kind === "unreadable") {
      if (ownerOf(w, undefined, managerNames) === manager) {
        warn(`Warning: cannot read istate manager of ${w} (${rec.error}); not stopping it (name prefix is not trusted for stop)`);
      }
      continue;
    }
    if (ownerOf(w, rec.kind === "value" ? rec.manager : undefined, managerNames) === manager) out.push(w);
  }
  return out;
}

/**
 * Worker → manager ownership. istate `manager` wins; name prefix `<mgr>-` is the fallback
 * for workers that never recorded one. A recorded manager that is not among `managerNames`
 * still wins (the worker is then unowned for display), so a stale prefix never overrides it.
 */
export function ownerOf(
  workerName: string,
  recordedManager: string | undefined,
  managerNames: string[]
): string | undefined {
  if (recordedManager) return managerNames.includes(recordedManager) ? recordedManager : undefined;
  // Longest prefix wins so `a-b-w1` belongs to `a-b`, not `a`.
  let best: string | undefined;
  for (const m of managerNames) {
    if (workerName.startsWith(`${m}-`) && (!best || m.length > best.length)) best = m;
  }
  return best;
}
