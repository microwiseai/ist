import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  CallerClass,
  CallerDeps,
  classifyCaller,
  readTmuxNameFromRecord,
  resolveTmuxSession,
  TmuxRecord,
} from "../src/caller";
import {
  buildIseshStartArgs,
  buildIstateManagerArgs,
  CREATE_DEPRECATION_WARNING,
  mapCreateOptions,
  ownerFromRecord,
  ownerOf,
  RecordedManager,
  PlanDeps,
  planStart,
  ProcResult,
  runCreate,
  runStart,
  SessionLookup,
  StartDeps,
  stopWorkerTargets,
} from "../src/start";
import { readRecordedManagerFile } from "../src/state";

// ─── fixtures ────────────────────────────────────────────

const SESSIONS: Record<string, SessionLookup & { tmux?: string }> = {
  "mgr-a": { profile: "tda-manager", workspace: "/ws/a", tmux: "ist--mgr-a" },
  "mgr-b": { profile: "tda-manager", workspace: "/ws/b", tmux: "custom-tmux-b" },
  "mgr-nows": { profile: "tda-manager" },
  "w1": { profile: "tda-worker", workspace: "/ws/a", tmux: "ist--w1" },
  // existing worker whose repo differs from its manager's workspace (restart regression)
  "mgr-a-api": { profile: "tda-worker", workspace: "/repo/api" },
  "qa": { profile: "qa-code", workspace: "/ws/a", tmux: "ist--qa" },
  "dup1": { profile: "tda-manager", tmux: "shared" },
  "dup2": { profile: "tda-manager", tmux: "shared" },
  // existing session with no stored profile (item c)
  "noprof": { workspace: "/ws/np" },
  // worker whose recorded manager was deleted (item a)
  "orphan-w": { profile: "tda-worker", workspace: "/repo/orphan" },
};
const RECORDED: Record<string, string> = { "mgr-a-api": "mgr-a", "w1": "mgr-a", "orphan-w": "gone-mgr" };
const recorded = (n: string): RecordedManager =>
  RECORDED[n] ? { kind: "value", manager: RECORDED[n] } : { kind: "none" };
const getSession = (n: string) => SESSIONS[n] ?? null;
const tmuxRec = (n: string): TmuxRecord =>
  SESSIONS[n]?.tmux ? { kind: "name", name: SESSIONS[n].tmux! } : { kind: "none" };

function deps(over: Partial<CallerDeps> = {}): CallerDeps {
  return {
    env: {},
    tmuxCurrentSession: () => undefined,
    tmuxPanePids: () => new Map(),
    ancestorPids: () => [100, 50, 1],
    listSessions: () => Object.keys(SESSIONS),
    getProfile: (n) => (SESSIONS[n] ? SESSIONS[n].profile ?? "" : undefined),
    getTmuxName: tmuxRec,
    ...over,
  };
}

// ─── caller classification ──────────────────────────────

const kind = (c: CallerClass) => c.kind;
const detail = (c: CallerClass) => ("detail" in c ? c.detail : "");

test("caller (QA 7): ITDA_SESSION and tmux agree → manager via env", () => {
  const r = classifyCaller(deps({ env: { ITDA_SESSION: "mgr-a", TMUX: "x", TMUX_PANE: "%1" }, tmuxCurrentSession: () => "ist--mgr-a" }));
  assert.deepEqual(r, { kind: "manager", manager: "mgr-a", source: "env" });
});

test("caller (QA 7): ITDA_SESSION and tmux resolve to different sessions → unknown", () => {
  const r = classifyCaller(deps({ env: { ITDA_SESSION: "mgr-a", TMUX: "x", TMUX_PANE: "%1" }, tmuxCurrentSession: () => "custom-tmux-b" }));
  assert.equal(kind(r), "unknown");
  assert.match(detail(r), /ITDA_SESSION=mgr-a but tmux session 'custom-tmux-b' \(via tmux\) belongs to mgr-b/);
  // same via ancestry
  const r2 = classifyCaller(deps({ env: { ITDA_SESSION: "mgr-a" }, tmuxPanePids: () => new Map([[50, "custom-tmux-b"]]) }));
  assert.equal(kind(r2), "unknown");
});

test("caller (QA 7): only env available (tmux unresolved or matches no session) → env used", () => {
  assert.equal(kind(classifyCaller(deps({ env: { ITDA_SESSION: "mgr-a" } }))), "manager");
  assert.equal(kind(classifyCaller(deps({ env: { ITDA_SESSION: "mgr-a", TMUX: "x", TMUX_PANE: "%1" }, tmuxCurrentSession: () => "unrelated" }))), "manager");
  // ambiguous tmux name that includes the env value is not a disagreement
  assert.equal(kind(classifyCaller(deps({ env: { ITDA_SESSION: "dup1", TMUX: "x", TMUX_PANE: "%1" }, tmuxCurrentSession: () => "shared" }))), "manager");
});

test("caller: ITDA_SESSION pointing at a worker → unknown, no fallback", () => {
  const r = classifyCaller(deps({ env: { ITDA_SESSION: "w1", TMUX: "x", TMUX_PANE: "%1" }, tmuxCurrentSession: () => "ist--w1" }));
  assert.equal(kind(r), "unknown");
  assert.match(detail(r), /profile 'tda-worker'/);
});

test("caller: ITDA_SESSION without a sesh config → unknown (never outside)", () => {
  const r = classifyCaller(deps({ env: { ITDA_SESSION: "ghost" } }));
  assert.equal(kind(r), "unknown");
  assert.match(detail(r), /no sesh config/);
});

test("caller: tmux #S matched against recorded tmux_session (no ist-- stripping)", () => {
  const r = classifyCaller(deps({ env: { TMUX: "x", TMUX_PANE: "%1" }, tmuxCurrentSession: () => "custom-tmux-b" }));
  assert.deepEqual(r, { kind: "manager", manager: "mgr-b", source: "tmux" });
});

test("caller: tmux name that only looks like ist--<name> but is not recorded → outside", () => {
  const r = classifyCaller(
    deps({ env: { TMUX: "x", TMUX_PANE: "%1" }, tmuxCurrentSession: () => "ist--mgr-b" }) // mgr-b records custom-tmux-b
  );
  assert.equal(kind(r), "outside");
  assert.match(detail(r), /matches no sesh session/);
});

test("caller: no TMUX → ancestry ↔ pane_pid", () => {
  const r = classifyCaller(deps({ tmuxPanePids: () => new Map([[50, "ist--mgr-a"], [7, "ist--w1"]]) }));
  assert.deepEqual(r, { kind: "manager", manager: "mgr-a", source: "ancestry" });
});

test("caller: TMUX set but #S fails → ancestry fallback", () => {
  const t = resolveTmuxSession(
    deps({ env: { TMUX: "x", TMUX_PANE: "%1" }, tmuxCurrentSession: () => undefined, tmuxPanePids: () => new Map([[100, "ist--mgr-a"]]) })
  );
  assert.deepEqual(t, { tmuxSession: "ist--mgr-a", source: "ancestry" });
});

test("caller (R1): #S is queried for $TMUX_PANE (targeted), not the current client", () => {
  const panes: string[] = [];
  const r = classifyCaller(
    deps({ env: { TMUX: "x", TMUX_PANE: "%7" }, tmuxCurrentSession: (p) => (panes.push(p), "ist--mgr-a") })
  );
  assert.deepEqual(r, { kind: "manager", manager: "mgr-a", source: "tmux" });
  assert.deepEqual(panes, ["%7"]);
});

test("caller (R1): TMUX set but no TMUX_PANE → #S skipped; ancestry used", () => {
  let called = false;
  const r = classifyCaller(
    deps({
      env: { TMUX: "x" },
      tmuxCurrentSession: () => ((called = true), "ist--mgr-b"), // would be the WRONG session
      tmuxPanePids: () => new Map([[50, "ist--mgr-a"]]),
    })
  );
  assert.equal(called, false);
  assert.deepEqual(r, { kind: "manager", manager: "mgr-a", source: "ancestry" });
});

test("caller (R1): TMUX set, no TMUX_PANE, no ancestry match → unknown (never the #S guess)", () => {
  let called = false;
  const r = classifyCaller(deps({ env: { TMUX: "x" }, tmuxCurrentSession: () => ((called = true), "ist--mgr-a") }));
  assert.equal(called, false);
  assert.equal(kind(r), "unknown");
  assert.match(detail(r), /could not be determined/);
});

test("caller (R1): with ITDA_SESSION, no TMUX_PANE → cross-check uses ancestry only", () => {
  const r = classifyCaller(
    deps({
      env: { ITDA_SESSION: "mgr-a", TMUX: "x" },
      tmuxCurrentSession: () => "custom-tmux-b", // untargeted #S would claim mgr-b → false mismatch
      tmuxPanePids: () => new Map([[100, "ist--mgr-a"]]),
    })
  );
  assert.deepEqual(r, { kind: "manager", manager: "mgr-a", source: "env" });
});

test("caller: not in tmux, no pane match, no env → outside (owner terminal)", () => {
  assert.equal(kind(classifyCaller(deps())), "outside");
});

test("caller: TMUX set but session name undeterminable → unknown (fail-closed, smon rule)", () => {
  const r = classifyCaller(deps({ env: { TMUX: "x", TMUX_PANE: "%1" } }));
  assert.equal(kind(r), "unknown");
  assert.match(detail(r), /could not be determined/);
});

test("caller: resolved session not a manager (worker / qa) → unknown", () => {
  for (const tm of ["ist--w1", "ist--qa"]) {
    const r = classifyCaller(deps({ env: { TMUX: "x", TMUX_PANE: "%1" }, tmuxCurrentSession: () => tm }));
    assert.equal(kind(r), "unknown", tm);
    assert.match(detail(r), /not tda-manager/);
  }
});

test("caller: ambiguous tmux name → unknown", () => {
  const r = classifyCaller(deps({ env: { TMUX: "x", TMUX_PANE: "%1" }, tmuxCurrentSession: () => "shared" }));
  assert.equal(kind(r), "unknown");
  assert.match(detail(r), /several sesh sessions \(dup1, dup2\)/);
});

test("caller: no match but an unreadable active record → unknown, not outside", () => {
  const r = classifyCaller(
    deps({
      env: { TMUX: "x", TMUX_PANE: "%1" },
      tmuxCurrentSession: () => "ist--someone",
      getTmuxName: (n) => (n === "mgr-b" ? { kind: "unreadable", error: "EACCES" } : tmuxRec(n)),
    })
  );
  assert.equal(kind(r), "unknown");
  assert.match(detail(r), /unreadable \(mgr-b: EACCES\)/);
});

test("caller: unreadable record does not block an exact readable match", () => {
  const r = classifyCaller(
    deps({
      env: { TMUX: "x", TMUX_PANE: "%1" },
      tmuxCurrentSession: () => "ist--mgr-a",
      getTmuxName: (n) => (n === "mgr-b" ? { kind: "unreadable", error: "EACCES" } : tmuxRec(n)),
    })
  );
  assert.deepEqual(r, { kind: "manager", manager: "mgr-a", source: "tmux" });
});

// ─── active record reader ───────────────────────────────

const errno = (code: string) => Object.assign(new Error(`${code}: x`), { code });

test("record: ENOENT → none; other read error → unreadable", () => {
  assert.deepEqual(readTmuxNameFromRecord("/p", () => { throw errno("ENOENT"); }), { kind: "none" });
  const r = readTmuxNameFromRecord("/p", () => { throw errno("EACCES"); });
  assert.equal(r.kind, "unreadable");
  assert.match((r as { error: string }).error, /EACCES/);
});

test("record: invalid JSON / non-object → unreadable; no field → none; field → name", () => {
  assert.equal(readTmuxNameFromRecord("/p", () => "{not json").kind, "unreadable");
  assert.equal(readTmuxNameFromRecord("/p", () => "42").kind, "unreadable");
  assert.deepEqual(readTmuxNameFromRecord("/p", () => '{"profile":"x"}'), { kind: "none" });
  assert.deepEqual(readTmuxNameFromRecord("/p", () => '{"tmux_session":"ist--a"}'), { kind: "name", name: "ist--a" });
});

// ─── planStart ──────────────────────────────────────────

const OUTSIDE = (): CallerClass => ({ kind: "outside", detail: "owner terminal" });
const UNKNOWN = (): CallerClass => ({ kind: "unknown", detail: "session 'w1' is profile 'tda-worker'" });
const CALLER_A = (): CallerClass => ({ kind: "manager", manager: "mgr-a", source: "env" });
const CALLER_B = (): CallerClass => ({ kind: "manager", manager: "mgr-b", source: "env" });

function pd(classify: () => CallerClass, over: Partial<PlanDeps> = {}): PlanDeps {
  return { getSession, classifyCaller: classify, getRecordedManager: recorded, ...over };
}
const err = (p: ReturnType<typeof planStart>) => (p.ok ? "" : p.error);

test("plan (A): -w only from a tda-manager → worker of the caller, workspace = -w", () => {
  assert.deepEqual(planStart("mgr-a-new", { workspace: "/repo/new" }, pd(CALLER_A)), {
    ok: true, role: "worker", name: "mgr-a-new", profile: "tda-worker", workspace: "/repo/new",
    manager: "mgr-a", managerSource: "caller", existing: false, recordManager: true, fillProfile: false, cli: undefined,
  });
});

test("plan (B): -w only from outside sesh sessions → manager", () => {
  assert.deepEqual(planStart("mgr-new", { workspace: "/ws/n" }, pd(OUTSIDE)), {
    ok: true, role: "manager", name: "mgr-new", profile: "tda-manager", workspace: "/ws/n",
    manager: undefined, managerSource: undefined, existing: false, recordManager: false, fillProfile: false, cli: undefined,
  });
});

test("plan (C): -w only from a non-manager / undeterminable session → error", () => {
  assert.match(err(planStart("x", { workspace: "/ws/n" }, pd(UNKNOWN))), /Cannot determine the calling manager.*--worker-of.*--manager/);
});

test("plan: --manager -w → manager without consulting the caller; needs -w; exclusive with --worker-of", () => {
  let called = false;
  const p = planStart("mgr-sub", { manager: true, workspace: "/ws/s" }, pd(() => ((called = true), CALLER_A())));
  assert.ok(p.ok && p.role === "manager" && p.workspace === "/ws/s");
  assert.equal(called, false);
  assert.match(err(planStart("x", { manager: true }, pd(OUTSIDE))), /requires -w/);
  assert.match(err(planStart("x", { manager: true, workerOf: "mgr-a", workspace: "/w" }, pd(OUTSIDE))), /both --manager and --worker-of/);
});

test("plan: no flags from outside → error (does not create a manager)", () => {
  assert.match(err(planStart("x", {}, pd(OUTSIDE))), /Not called from a tda-manager session/);
});

test("plan: --worker-of inherits manager workspace; -w overrides", () => {
  const p1 = planStart("mgr-a-x", { workerOf: "mgr-a" }, pd(UNKNOWN));
  assert.ok(p1.ok && p1.role === "worker" && p1.workspace === "/ws/a" && p1.managerSource === "flag");
  const p2 = planStart("mgr-a-y", { workerOf: "mgr-a", workspace: "/repo" }, pd(UNKNOWN));
  assert.ok(p2.ok && p2.workspace === "/repo" && p2.profile === "tda-worker");
});

test("plan: no flags → caller manager; caller resolver not consulted when --worker-of given", () => {
  const p = planStart("mgr-a-z", {}, pd(CALLER_A));
  assert.ok(p.ok && p.manager === "mgr-a" && p.managerSource === "caller" && p.workspace === "/ws/a");
  let called = false;
  planStart("x", { workerOf: "mgr-a" }, pd(() => ((called = true), UNKNOWN())));
  assert.equal(called, false);
});

test("plan: errors — unknown manager, non-manager parent, no workspace, self, profile clash", () => {
  assert.match(err(planStart("x", { workerOf: "nope" }, pd(UNKNOWN))), /not found/);
  assert.match(err(planStart("x", { workerOf: "w1" }, pd(UNKNOWN))), /not tda-manager/);
  assert.match(err(planStart("x", { workerOf: "mgr-nows" }, pd(UNKNOWN))), /no workspace/);
  assert.match(err(planStart("mgr-a", { workerOf: "mgr-a" }, pd(UNKNOWN))), /itself/);
  assert.match(err(planStart("w1", { manager: true, workspace: "/x" }, pd(UNKNOWN))), /already exists with profile 'tda-worker'/);
});

// ─── restart (existing session) ─────────────────────────

test("restart regression: worker whose repo differs from manager keeps its stored workspace", () => {
  for (const opts of [{ workerOf: "mgr-a" }, {}]) {
    const p = planStart("mgr-a-api", opts, pd(CALLER_A));
    assert.ok(p.ok, JSON.stringify(p));
    assert.equal(p.workspace, "/repo/api"); // not the manager's /ws/a
    assert.equal(p.existing, true);
    assert.equal(p.recordManager, false); // same recorded manager → left as is
  }
});

test("restart: explicit -w equal to stored is fine; different → error", () => {
  assert.ok(planStart("mgr-a-api", { workerOf: "mgr-a", workspace: "/repo/api" }, pd(UNKNOWN)).ok);
  assert.match(
    err(planStart("mgr-a-api", { workerOf: "mgr-a", workspace: "/elsewhere" }, pd(UNKNOWN))),
    /already exists with workspace '\/repo\/api'/
  );
});

test("restart: a different manager than the recorded one → error (ownership not changed)", () => {
  assert.match(err(planStart("mgr-a-api", {}, pd(CALLER_B))), /recorded as a worker of 'mgr-a', not 'mgr-b'/);
  assert.match(err(planStart("mgr-a-api", { workerOf: "mgr-b" }, pd(UNKNOWN))), /recorded as a worker of 'mgr-a'/);
});

test("restart: no recorded manager → recorded on restart", () => {
  const p = planStart("mgr-a-api", { workerOf: "mgr-a" }, pd(UNKNOWN, { getRecordedManager: () => ({ kind: "none" }) }));
  assert.ok(p.ok && p.recordManager === true);
});

test("restart: existing manager can be restarted with --manager and no -w", () => {
  const p = planStart("mgr-a", { manager: true }, pd(UNKNOWN));
  assert.ok(p.ok && p.role === "manager" && p.workspace === "/ws/a" && p.existing);
});

// ─── argv builders (parity with the manual two-step) ────

test("argv: new session mirrors `isesh start -p <profile> -w <ws> -d` + ITDA_SESSION", () => {
  assert.deepEqual(buildIseshStartArgs({ name: "w", profile: "tda-worker", workspace: "/r" }), [
    "start", "w", "-d", "-p", "tda-worker", "-w", "/r", "--env-var", "ITDA_SESSION=w",
  ]);
  assert.deepEqual(buildIstateManagerArgs("w", "m"), ["set", "manager", "m", "--session", "w"]);
});

test("argv: restart passes the name only (no -p / -w merged into stored config)", () => {
  assert.deepEqual(buildIseshStartArgs({ name: "w", profile: "tda-worker", workspace: "/r", existing: true }), [
    "start", "w", "-d", "--env-var", "ITDA_SESSION=w",
  ]);
});

// ─── runStart (execution, injected I/O) ─────────────────

interface Calls { isesh: string[][]; setManager: Array<[string, string]> }

function sd(over: Partial<StartDeps> = {}, classify: () => CallerClass = CALLER_A): { deps: StartDeps; calls: Calls } {
  const calls: Calls = { isesh: [], setManager: [] };
  const deps: StartDeps = {
    ...pd(classify),
    isRunning: () => false,
    spawnIsesh: (args) => (calls.isesh.push(args), { status: 0 }),
    setManager: (w, m) => (calls.setManager.push([w, m]), { status: 0 }),
    ...over,
  };
  // keep call recording even when spawnIsesh / setManager are overridden
  if (over.spawnIsesh) {
    const f = over.spawnIsesh;
    deps.spawnIsesh = (args) => (calls.isesh.push(args), f(args));
  }
  if (over.setManager) {
    const f = over.setManager;
    deps.setManager = (w, m) => (calls.setManager.push([w, m]), f(w, m));
  }
  return { deps, calls };
}
const texts = (r: { messages: { text: string }[] }) => r.messages.map((m) => m.text).join("\n");

test("run: new worker → isesh with -p/-w, then istate set manager", () => {
  const { deps, calls } = sd();
  const r = runStart("mgr-a-new", { workspace: "/repo/new" }, deps);
  assert.equal(r.code, 0);
  assert.deepEqual(calls.isesh, [["start", "mgr-a-new", "-d", "-p", "tda-worker", "-w", "/repo/new", "--env-var", "ITDA_SESSION=mgr-a-new"]]);
  assert.deepEqual(calls.setManager, [["mgr-a-new", "mgr-a"]]);
  assert.match(texts(r), /Starting tda-worker session.*\nRecorded manager: mgr-a-new → mgr-a/);
});

test("run: restart regression → isesh gets the name only, manager not re-recorded", () => {
  const { deps, calls } = sd();
  const r = runStart("mgr-a-api", { workerOf: "mgr-a" }, deps);
  assert.equal(r.code, 0);
  assert.deepEqual(calls.isesh, [["start", "mgr-a-api", "-d", "--env-var", "ITDA_SESSION=mgr-a-api"]]);
  assert.deepEqual(calls.setManager, []);
  assert.match(texts(r), /Restarting.*\nManager unchanged/);
});

test("run: already running → error, nothing spawned", () => {
  const { deps, calls } = sd({ isRunning: (n) => n === "mgr-a-api" });
  const r = runStart("mgr-a-api", { workerOf: "mgr-a" }, deps);
  assert.equal(r.code, 1);
  assert.match(texts(r), /Error: Session already running: mgr-a-api/);
  assert.equal(calls.isesh.length, 0);
});

test("run: isesh spawn error / non-zero exit → error with cause, no istate write", () => {
  const e1 = sd({ spawnIsesh: (): ProcResult => ({ status: null, error: new Error("spawn isesh ENOENT") }) });
  const r1 = runStart("mgr-a-new", { workerOf: "mgr-a" }, e1.deps);
  assert.equal(r1.code, 1);
  assert.match(texts(r1), /isesh start failed: spawn isesh ENOENT/);
  assert.equal(e1.calls.setManager.length, 0);

  const e2 = sd({ spawnIsesh: (): ProcResult => ({ status: 3 }) });
  const r2 = runStart("mgr-a-new", { workerOf: "mgr-a" }, e2.deps);
  assert.equal(r2.code, 3);
  assert.match(texts(r2), /isesh start failed \(exit 3\)/);
  assert.equal(e2.calls.setManager.length, 0);
});

test("run: istate failure → error naming the cause and the manual command", () => {
  const e1 = sd({ setManager: (): ProcResult => ({ status: null, error: new Error("spawn istate EACCES") }) });
  const r1 = runStart("mgr-a-new", { workerOf: "mgr-a" }, e1.deps);
  assert.equal(r1.code, 1);
  assert.match(texts(r1), /recording manager failed \(spawn istate EACCES\)\. Run: istate set manager mgr-a --session mgr-a-new/);

  const e2 = sd({ setManager: (): ProcResult => ({ status: 2 }) });
  assert.match(texts(runStart("mgr-a-new", { workerOf: "mgr-a" }, e2.deps)), /recording manager failed \(exit 2\)/);
});

test("run: plan error → code 1, nothing spawned; onMessage gets messages in order", () => {
  const seen: string[] = [];
  const { deps, calls } = sd({}, UNKNOWN);
  const r = runStart("x", { workspace: "/w" }, deps, (m) => seen.push(m.text));
  assert.equal(r.code, 1);
  assert.equal(calls.isesh.length, 0);
  assert.deepEqual(seen, r.messages.map((m) => m.text));
});

test("run: manager → no istate write", () => {
  const { deps, calls } = sd({}, OUTSIDE);
  assert.equal(runStart("mgr-new", { workspace: "/ws/n" }, deps).code, 0);
  assert.equal(calls.setManager.length, 0);
});

// ─── itda create alias ──────────────────────────────────

test("create: mapping keeps old meaning (-w = manager, --worker-of = worker)", () => {
  assert.deepEqual(mapCreateOptions({ workspace: "/w" }), { ok: true, options: { workspace: "/w", manager: true } });
  assert.deepEqual(mapCreateOptions({ workerOf: "m" }), { ok: true, options: { workerOf: "m" } });
  assert.deepEqual(mapCreateOptions({ workspace: "/w", workerOf: "m" }), { ok: false, error: "Cannot use both -w and --worker-of options" });
  assert.deepEqual(mapCreateOptions({}), { ok: false, error: "Must specify either -w <path> or --worker-of <parent>" });
});

test("create: warning first; both / neither → error without spawning", () => {
  for (const opts of [{ workspace: "/w", workerOf: "mgr-a" }, {}]) {
    const { deps, calls } = sd();
    const r = runCreate("x", opts, deps);
    assert.equal(r.code, 1);
    assert.equal(r.messages[0].text, CREATE_DEPRECATION_WARNING);
    assert.match(r.messages[1].text, /^Error: (Cannot use both|Must specify either)/);
    assert.equal(calls.isesh.length, 0);
  }
});

test("create -w from inside a manager still creates a manager (caller not consulted)", () => {
  let called = false;
  const { deps, calls } = sd({}, () => ((called = true), CALLER_A()));
  const r = runCreate("mgr-c", { workspace: "/ws/c" }, deps);
  assert.equal(r.code, 0);
  assert.equal(called, false);
  assert.equal(r.messages[0].text, CREATE_DEPRECATION_WARNING);
  assert.deepEqual(calls.isesh[0].slice(0, 5), ["start", "mgr-c", "-d", "-p", "tda-manager"]);
  assert.equal(calls.setManager.length, 0);
});

// ─── next patch: items c / a / b / d / e / --cli ────────

test("(c) restart with no stored profile → -p filled in; stored profile → no -p", () => {
  const p = planStart("noprof", { workerOf: "mgr-a" }, pd(UNKNOWN));
  assert.ok(p.ok && p.existing && p.fillProfile && p.workspace === "/ws/np");
  assert.deepEqual(buildIseshStartArgs(p as any), [
    "start", "noprof", "-d", "-p", "tda-worker", "--env-var", "ITDA_SESSION=noprof",
  ]);
  const q = planStart("mgr-a-api", { workerOf: "mgr-a" }, pd(UNKNOWN));
  assert.ok(q.ok && !q.fillProfile);
  assert.ok(!buildIseshStartArgs(q as any).includes("-p"));
});

test("(c) runStart passes -p for a profile-less restart", () => {
  const { deps, calls } = sd();
  assert.equal(runStart("noprof", { manager: true }, deps).code, 0);
  assert.deepEqual(calls.isesh[0], ["start", "noprof", "-d", "-p", "tda-manager", "--env-var", "ITDA_SESSION=noprof"]);
});

test("(a) recorded manager deleted → error with the istate reassign command", () => {
  const e = err(planStart("orphan-w", { workerOf: "mgr-a" }, pd(UNKNOWN)));
  assert.match(e, /recorded as a worker of 'gone-mgr', which no longer exists/);
  assert.match(e, /istate set manager mgr-a --session orphan-w/);
  // a still-existing different manager keeps the old message (no reassign hint)
  assert.doesNotMatch(err(planStart("mgr-a-api", { workerOf: "mgr-b" }, pd(UNKNOWN))), /istate set manager/);
});

test("(b) -w compared after path.resolve: trailing slash / '..' equal; real difference errors", () => {
  for (const w of ["/repo/api/", "/repo/x/../api", "/repo//api"]) {
    assert.ok(planStart("mgr-a-api", { workerOf: "mgr-a", workspace: w }, pd(UNKNOWN)).ok, w);
  }
  assert.match(err(planStart("mgr-a-api", { workerOf: "mgr-a", workspace: "/repo/apix" }, pd(UNKNOWN))), /already exists with workspace/);
});

test("(d) restarting an existing manager without --manager → errors carry the --manager hint", () => {
  // from another manager: would be planned as a worker → profile clash
  assert.match(err(planStart("mgr-a", {}, pd(CALLER_B))), /profile 'tda-manager' \(requested tda-worker\)\. To restart the existing manager mgr-a, pass --manager\./);
  // from an owner terminal without -w
  assert.match(err(planStart("mgr-a", {}, pd(OUTSIDE))), /Not called from a tda-manager session.*pass --manager/);
  // undeterminable caller
  assert.match(err(planStart("mgr-a", {}, pd(UNKNOWN))), /Cannot determine the calling manager.*pass --manager/);
  // non-manager sessions get no such hint
  assert.doesNotMatch(err(planStart("w1", {}, pd(OUTSIDE))), /--manager\./);
});

test("(e / QA 5) unreadable istate on worker restart → error (fail-closed), nothing spawned", () => {
  const unreadable = () => ({ kind: "unreadable" as const, error: "EACCES: permission denied" });
  assert.match(
    err(planStart("mgr-a-api", { workerOf: "mgr-b" }, pd(UNKNOWN, { getRecordedManager: unreadable }))),
    /Cannot read the recorded manager of mgr-a-api \(EACCES: permission denied\); refusing to restart \(fail-closed\)/
  );
  const { deps, calls } = sd({ getRecordedManager: unreadable });
  assert.equal(runStart("mgr-a-api", { workerOf: "mgr-a" }, deps).code, 1);
  assert.equal(calls.isesh.length, 0);
  // a new worker does not read istate at all
  assert.ok(planStart("brand-new", { workerOf: "mgr-a" }, pd(UNKNOWN, { getRecordedManager: unreadable })).ok);
});

test("(QA 5) istate reader: ENOENT/absent/empty → none; read/parse/type failure → unreadable", () => {
  const errnoErr = (code: string) => Object.assign(new Error(`${code}: x`), { code });
  assert.deepEqual(readRecordedManagerFile("/s", () => { throw errnoErr("ENOENT"); }), { kind: "none" });
  assert.equal(readRecordedManagerFile("/s", () => { throw errnoErr("EACCES"); }).kind, "unreadable");
  assert.equal(readRecordedManagerFile("/s", () => "{oops").kind, "unreadable");
  assert.equal(readRecordedManagerFile("/s", () => "[1]").kind, "unreadable");
  assert.equal(readRecordedManagerFile("/s", () => '{"manager":42}').kind, "unreadable");
  assert.deepEqual(readRecordedManagerFile("/s", () => "{}"), { kind: "none" });
  assert.deepEqual(readRecordedManagerFile("/s", () => '{"manager":""}'), { kind: "none" });
  assert.deepEqual(readRecordedManagerFile("/s", () => '{"manager":" m "}'), { kind: "value", manager: "m" });
});

test("(QA 5) tree/stop: unreadable istate → warning, then name-prefix fallback", () => {
  const warns: string[] = [];
  const owner = ownerFromRecord("a-w1", { kind: "unreadable", error: "EIO" }, ["a", "c"], (m) => warns.push(m));
  assert.equal(owner, "a");
  assert.equal(warns.length, 1);
  assert.match(warns[0], /^Warning: cannot read istate manager of a-w1 \(EIO\); falling back to name prefix/);
  assert.equal(ownerFromRecord("a-w1", { kind: "value", manager: "c" }, ["a", "c"], (m) => warns.push(m)), "c");
  assert.equal(warns.length, 1);
});

test("(--cli) passed through to isesh on new and restarted sessions", () => {
  const { deps, calls } = sd();
  assert.equal(runStart("mgr-a-new", { workerOf: "mgr-a", cli: "cursor" }, deps).code, 0);
  assert.deepEqual(calls.isesh[0], [
    "start", "mgr-a-new", "-d", "-p", "tda-worker", "-w", "/ws/a", "--cli", "cursor", "--env-var", "ITDA_SESSION=mgr-a-new",
  ]);
  assert.equal(runStart("mgr-a-api", { workerOf: "mgr-a", cli: "codex" }, deps).code, 0);
  assert.deepEqual(calls.isesh[1], ["start", "mgr-a-api", "-d", "--cli", "codex", "--env-var", "ITDA_SESSION=mgr-a-api"]);
  // omitted → no --cli flag
  assert.ok(!buildIseshStartArgs({ name: "x", profile: "tda-worker", workspace: "/w" }).includes("--cli"));
});

// ─── itda stop targets (n3) ─────────────────────────────

test("(n3) stop: unreadable istate worker is skipped with a warning, never stopped by prefix", () => {
  const recs: Record<string, RecordedManager> = {
    "a-w1": { kind: "value", manager: "a" },
    "a-w2": { kind: "unreadable", error: "EACCES" }, // prefix says a → skipped + warned
    "free": { kind: "value", manager: "a" },          // recorded, no prefix → stopped
    "a-w3": { kind: "value", manager: "c" },          // prefix a, recorded c → not ours
    "a-w4": { kind: "none" },                         // prefix fallback → stopped
    "c-w9": { kind: "unreadable", error: "EIO" },     // unrelated unreadable → skipped silently
  };
  const warns: string[] = [];
  const t = stopWorkerTargets("a", Object.keys(recs), ["a", "c"], (w) => recs[w], (m) => warns.push(m));
  assert.deepEqual(t, ["a-w1", "free", "a-w4"]);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /cannot read istate manager of a-w2 \(EACCES\); not stopping it/);
});

test("(n3) tree keeps the warn + prefix fallback for the same unreadable worker", () => {
  const warns: string[] = [];
  assert.equal(ownerFromRecord("a-w2", { kind: "unreadable", error: "EACCES" }, ["a", "c"], (m) => warns.push(m)), "a");
  assert.equal(warns.length, 1);
});

// ─── ownership (tree/stop) ──────────────────────────────

test("owner: istate manager first, prefix fallback, longest prefix wins", () => {
  const mgrs = ["a", "a-b", "c"];
  assert.equal(ownerOf("a-b-w1", undefined, mgrs), "a-b");
  assert.equal(ownerOf("a-w1", undefined, mgrs), "a");
  assert.equal(ownerOf("free", "c", mgrs), "c");          // recorded, no prefix
  assert.equal(ownerOf("a-w2", "c", mgrs), "c");          // recorded beats prefix
  assert.equal(ownerOf("a-w3", "gone", mgrs), undefined); // recorded manager not present
  assert.equal(ownerOf("zzz", undefined, mgrs), undefined);
});
