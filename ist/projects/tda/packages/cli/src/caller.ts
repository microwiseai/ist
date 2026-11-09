/**
 * Resolve the calling tda-manager session (default for `itda start --worker-of`).
 *
 * Order (modelled on smon-cli callerGuard.resolveSession, fail-closed):
 *   1. ITDA_SESSION env — injected by `itda start` via `isesh start --env-var`. If tmux also
 *      resolves to sesh session(s) and the env value is not among them → unknown.
 *   2. tmux session name — `tmux display-message -p -t "$TMUX_PANE" '#S'` when $TMUX and
 *      $TMUX_PANE are set (skipped without $TMUX_PANE), else the ancestor pid ↔ tmux pane_pid match. The tmux name is NOT parsed (no `ist--` strip):
 *      it is looked up against each sesh session's active record `tmux_session` field
 *      (~/.ist/sessions/<name>.json via sesh-session getActiveSessionPath). The sesh config
 *      (SessionConfig) itself has no tmux-name field.
 *   3. The resolved session is used only if its profile is tda-manager.
 *   4. Not inside any sesh session → "outside" (owner terminal). Anything else (non-manager
 *      session, ambiguous match, tmux name unknown) → "unknown" = error. Never guess.
 */

import * as fs from "fs";
import { execSync } from "child_process";

export const ITDA_SESSION_ENV = "ITDA_SESSION";
export const MANAGER_PROFILE = "tda-manager";

export type CallerSource = "env" | "tmux" | "ancestry";

export interface CallerDeps {
  env: Record<string, string | undefined>;
  /**
   * tmux `#S` of the given pane (`tmux display-message -p -t <pane> '#S'`), undefined on failure.
   * Always targeted at $TMUX_PANE: an untargeted `display-message` reports the most recently
   * used client's session, which can be a different session than the caller's.
   */
  tmuxCurrentSession: (pane: string) => string | undefined;
  /** pane_pid → tmux session name for every pane. */
  tmuxPanePids: () => Map<number, string>;
  /** Own pid up to init. */
  ancestorPids: () => number[];
  /** All sesh session names. */
  listSessions: () => string[];
  /** sesh session profile (undefined if no config). */
  getProfile: (name: string) => string | undefined;
  /** tmux session name recorded in a sesh session's active record. */
  getTmuxName: (name: string) => TmuxRecord;
}

/**
 * Active-record lookup result. `none` = no record (ENOENT) or a record without
 * `tmux_session`; `unreadable` = a record exists but cannot be read/parsed.
 */
export type TmuxRecord =
  | { kind: "none" }
  | { kind: "name"; name: string }
  | { kind: "unreadable"; error: string };

/**
 * Who is calling itda:
 * - `manager`: a sesh session with profile tda-manager (usable as the default manager).
 * - `outside`: not inside any sesh session (owner terminal) — ITDA_SESSION unset and the
 *   caller's tmux session (if any) matches no sesh session's `tmux_session`.
 * - `unknown`: inside a sesh session that is not a tda-manager, or the caller cannot be
 *   determined (fail-closed — callers must treat it as an error, never as `outside`).
 */
export type CallerClass =
  | { kind: "manager"; manager: string; source: CallerSource }
  | { kind: "outside"; detail: string }
  | { kind: "unknown"; detail: string };

/**
 * tmux name of the calling process: #S of $TMUX_PANE (only when both $TMUX and $TMUX_PANE
 * are set) → ancestry ↔ pane_pid. Without $TMUX_PANE the #S lookup is skipped entirely.
 */
export function resolveTmuxSession(
  deps: Pick<CallerDeps, "env" | "tmuxCurrentSession" | "tmuxPanePids" | "ancestorPids">
): { tmuxSession: string; source: "tmux" | "ancestry" } | undefined {
  const pane = deps.env.TMUX_PANE?.trim();
  if (deps.env.TMUX && pane) {
    const s = deps.tmuxCurrentSession(pane);
    if (s) return { tmuxSession: s, source: "tmux" };
  }
  const panes = deps.tmuxPanePids();
  if (panes.size > 0) {
    for (const pid of deps.ancestorPids()) {
      const s = panes.get(pid);
      if (s) return { tmuxSession: s, source: "ancestry" };
    }
  }
  return undefined;
}

/** sesh sessions whose active record names `tmuxSession`, plus records that could not be read. */
function matchTmux(deps: CallerDeps, tmuxSession: string): { matches: string[]; unreadable: string[] } {
  const matches: string[] = [];
  const unreadable: string[] = [];
  for (const n of deps.listSessions()) {
    const rec = deps.getTmuxName(n);
    if (rec.kind === "name" && rec.name === tmuxSession) matches.push(n);
    else if (rec.kind === "unreadable") unreadable.push(`${n}: ${rec.error}`);
  }
  return { matches, unreadable };
}

export function classifyCaller(deps: CallerDeps): CallerClass {
  let name: string;
  let source: CallerSource;
  let via: string;

  const fromEnv = deps.env[ITDA_SESSION_ENV]?.trim();
  if (fromEnv) {
    // ITDA_SESSION is only set by itda inside a session it launched: never "outside".
    // Cross-check with tmux: when tmux also resolves to sesh session(s) and none is the env
    // value, the two signals disagree (e.g. env inherited into another session) → unknown.
    const t = resolveTmuxSession(deps);
    if (t) {
      const { matches } = matchTmux(deps, t.tmuxSession);
      if (matches.length > 0 && !matches.includes(fromEnv)) {
        return {
          kind: "unknown",
          detail: `${ITDA_SESSION_ENV}=${fromEnv} but tmux session '${t.tmuxSession}' (via ${t.source}) belongs to ${matches.join(", ")}`,
        };
      }
    }
    name = fromEnv;
    source = "env";
    via = `${ITDA_SESSION_ENV}=${fromEnv}`;
  } else {
    const t = resolveTmuxSession(deps);
    if (!t) {
      // smon callerGuard: inside tmux but the session name is unknown → fail-closed.
      if (deps.env.TMUX) {
        return { kind: "unknown", detail: "inside tmux but the tmux session name could not be determined" };
      }
      return { kind: "outside", detail: `${ITDA_SESSION_ENV} unset, not in tmux` };
    }
    const { matches, unreadable } = matchTmux(deps, t.tmuxSession);
    if (matches.length === 0 && unreadable.length > 0) {
      // A record we could not read may be the caller's own: never conclude "outside".
      return {
        kind: "unknown",
        detail: `tmux session '${t.tmuxSession}' matches no readable sesh session, and some active records are unreadable (${unreadable.join("; ")})`,
      };
    }
    if (matches.length === 0) {
      return {
        kind: "outside",
        detail: `${ITDA_SESSION_ENV} unset, tmux session '${t.tmuxSession}' (via ${t.source}) matches no sesh session`,
      };
    }
    if (matches.length > 1) {
      return {
        kind: "unknown",
        detail: `tmux session '${t.tmuxSession}' matches several sesh sessions (${matches.join(", ")})`,
      };
    }
    name = matches[0];
    source = t.source;
    via = `tmux '${t.tmuxSession}' via ${t.source}`;
  }

  const profile = deps.getProfile(name);
  if (profile === undefined) {
    return { kind: "unknown", detail: `session '${name}' (${via}) has no sesh config` };
  }
  if (profile !== MANAGER_PROFILE) {
    return {
      kind: "unknown",
      detail: `session '${name}' (${via}) is profile '${profile || "(none)"}', not ${MANAGER_PROFILE}`,
    };
  }
  return { kind: "manager", manager: name, source };
}

// ─── default I/O ───────────────────────────────────────────

function sh(cmd: string): string | undefined {
  try {
    return execSync(cmd, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], timeout: 3000 }).trim();
  } catch {
    return undefined;
  }
}

export function readAncestorPids(start: number = process.pid): number[] {
  const out: number[] = [];
  let pid = start;
  for (let i = 0; i < 64 && pid > 1; i++) {
    out.push(pid);
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const ppid = Number(rest[1]);
      if (!Number.isFinite(ppid) || ppid === pid) break;
      pid = ppid;
    } catch {
      const p = sh(`ps -o ppid= -p ${pid}`);
      const ppid = p ? Number(p) : NaN;
      if (!Number.isFinite(ppid) || ppid <= 0) break;
      pid = ppid;
    }
  }
  return out;
}

export function tmuxPanePidsDefault(): Map<number, string> {
  const m = new Map<number, string>();
  const raw = sh(`tmux list-panes -a -F '#{pane_pid} #S'`);
  for (const line of raw?.split("\n") ?? []) {
    const sp = line.indexOf(" ");
    if (sp > 0) m.set(Number(line.slice(0, sp)), line.slice(sp + 1));
  }
  return m;
}

/**
 * Read `tmux_session` from a JSON active-session record.
 * Only a missing file (ENOENT) is `none`; any other read/parse failure is `unreadable`.
 */
export function readTmuxNameFromRecord(
  recordPath: string,
  readFile: (p: string) => string = (p) => fs.readFileSync(p, "utf-8")
): TmuxRecord {
  let raw: string;
  try {
    raw = readFile(recordPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { kind: "none" };
    return { kind: "unreadable", error: e instanceof Error ? e.message : String(e) };
  }
  try {
    const data = JSON.parse(raw);
    if (data && typeof data === "object") {
      return typeof data.tmux_session === "string" ? { kind: "name", name: data.tmux_session } : { kind: "none" };
    }
    return { kind: "unreadable", error: "record is not a JSON object" };
  } catch (e) {
    return { kind: "unreadable", error: `invalid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
}
