import { test } from "node:test";
import * as assert from "node:assert/strict";
import { computeNodeStatus, judgeSubtree, NodeInput, parseOnlyFilter, SBOT_APPROVER_RE, Thresholds } from "../src/status/judge";
import { emptyReplay } from "../src/status/detectorEvents";
import type { DetectorSessionState } from "../src/status/detectorEvents";
import type { SmonSessionEntry } from "../src/status/smonLive";
import { buildStatusReport, renderStatusText } from "../src/status/report";

const MIN = 60_000;
const NOW = 1_000 * MIN;
const TH: Thresholds = { stallMs: 10 * MIN, quietMs: 30 * MIN };

function det(state: DetectorSessionState["state"], agoMin: number, ended = false): DetectorSessionState {
  return { session: "x", state, since: NOW - agoMin * MIN, ended, endedAt: ended ? NOW - agoMin * MIN : null, endReason: null };
}
function sm(state: SmonSessionEntry["state"], extra: Partial<SmonSessionEntry> = {}): SmonSessionEntry {
  return {
    session: "x", role: "primary", state, waitingSince: null, waitingStatus: null, escalation: null,
    botJudging: false, lastUpdated: NOW, daemonPid: 1, ...extra,
  };
}
function node(name: string, role: NodeInput["role"], d: DetectorSessionState | null, s: SmonSessionEntry | null, tmux: NodeInput["tmux"] = "running") {
  return computeNodeStatus({ name, role, tmux, detector: d, smon: s }, [], NOW);
}

test("node: smon waiting substatus wins; unwatched falls back to detector", () => {
  const n1 = node("w", "worker", det("waiting", 3), sm("waiting", { waitingStatus: "judging", waitingSince: NOW - 2 * MIN }));
  assert.equal(n1.state, "waiting:judging");
  assert.equal(n1.durationMs, 2 * MIN);
  const n2 = node("w", "worker", det("waiting", 12), null);
  assert.equal(n2.state, "waiting:unwatched");
  assert.equal(n2.unwatched, true);
  const n3 = node("w", "worker", det("active", 1), sm("stopped"));
  assert.equal(n3.state, "active");
  assert.match(n3.mismatch!, /smon stopped/);
  const n4 = node("w", "worker", det("idle", 5), sm("idle"), "stopped");
  assert.equal(n4.state, "stopped");
});

test("node: blocked-on from messenger edge", () => {
  const n = computeNodeStatus(
    { name: "mgr", role: "manager", tmux: "running", detector: det("active", 20), smon: null },
    [{ from: "mgr", to: "mgr-w1", pid: 9, startedAt: NOW - 1 * MIN }],
    NOW,
  );
  assert.equal(n.state, "blocked-on");
  assert.equal(n.blockedOn, "mgr-w1");
});

test("verdict: STALLED beats AWAITING-HUMAN beats RUNNING", () => {
  const m = node("mgr", "manager", det("active", 1), null);
  const pending = node("mgr-a", "worker", det("waiting", 15), sm("waiting", { waitingStatus: "pending", waitingSince: NOW - 15 * MIN }));
  const esc = node("mgr-b", "worker", det("waiting", 5), sm("waiting", {
    waitingStatus: "escalated", waitingSince: NOW - 5 * MIN, escalation: { at: NOW, reason: "r", file: null, delivery: "delivered" },
  }));
  const s1 = judgeSubtree(m, [pending, esc], TH);
  assert.equal(s1.verdict, "STALLED");
  assert.equal(s1.reasons[0].node, "mgr-a");
  assert.equal(judgeSubtree(m, [esc], TH).verdict, "AWAITING-HUMAN");
  assert.equal(judgeSubtree(m, [], TH).verdict, "RUNNING");
});

test("verdict: short pending wait is RUNNING", () => {
  const m = node("mgr", "manager", det("idle", 40), null);
  const shortWait = node("mgr-a", "worker", det("waiting", 2), sm("waiting", { waitingStatus: "pending", waitingSince: NOW - 2 * MIN }));
  assert.equal(judgeSubtree(m, [shortWait], TH).verdict, "RUNNING");
});

test("rule 1: unwatched manager waiting ≥ stall is STALLED (no smon self-watch)", () => {
  const mw = node("mgr", "manager", det("waiting", 60), null);
  assert.equal(mw.state, "waiting:unwatched");
  assert.equal(mw.selfWatch, false);
  const s = judgeSubtree(mw, [], TH);
  assert.equal(s.verdict, "STALLED");
  assert.equal(s.reasons[0].node, "mgr");
  assert.match(s.reasons[0].why, /manager waiting, no smon self-watch/);
  // short wait: not yet stalled
  const short = node("mgr", "manager", det("waiting", 3), null);
  assert.equal(judgeSubtree(short, [], TH).verdict, "RUNNING");
});

test("rule 2: self-watch manager — judging is RUNNING, pending ≥ stall is STALLED", () => {
  const mk = (st: SmonSessionEntry["waitingStatus"], agoMin: number) =>
    computeNodeStatus(
      {
        name: "mgr", role: "manager", tmux: "running", detector: det("waiting", agoMin),
        smon: sm("waiting", { role: "self-watch", waitingStatus: st, waitingSince: NOW - agoMin * MIN, botJudging: st === "judging" }),
        smonRoles: ["self-watch"],
      },
      [], NOW,
    );
  const judging = mk("judging", 20);
  assert.equal(judging.selfWatch, true);
  assert.equal(judging.state, "waiting:judging");
  assert.equal(judgeSubtree(judging, [], TH).verdict, "RUNNING");
  assert.equal(judgeSubtree(mk("pending", 15), [], TH).verdict, "STALLED");
  assert.equal(judgeSubtree(mk("pending", 2), [], TH).verdict, "RUNNING");
});

test("rule 2: manager primary-watched as another manager's worker uses smon value", () => {
  const m = computeNodeStatus(
    { name: "token-mgr", role: "manager", tmux: "running", detector: det("waiting", 5),
      smon: sm("waiting", { waitingStatus: "escalated", waitingSince: NOW - 5 * MIN,
        escalation: { at: NOW, reason: "r", file: null, delivery: "delivered" } }),
      smonRoles: ["primary"] },
    [], NOW,
  );
  assert.equal(m.state, "waiting:escalated");
  assert.equal(m.selfWatch, false);
  assert.equal(judgeSubtree(m, [], TH).verdict, "AWAITING-HUMAN");
});

test("verdict: blocked-on idle target ≥ stall is STALLED", () => {
  const m = computeNodeStatus(
    { name: "mgr", role: "manager", tmux: "running", detector: det("active", 1), smon: null },
    [{ from: "mgr", to: "mgr-w1", pid: 9, startedAt: NOW - 1 * MIN }],
    NOW,
  );
  const w = node("mgr-w1", "worker", det("idle", 20), sm("idle"));
  const s = judgeSubtree(m, [w], TH);
  assert.equal(s.verdict, "STALLED");
  assert.match(s.reasons[0].why, /blocked-on mgr-w1/);
});

test("verdict: QUIESCENT only when everything quiet ≥ quiet-min, else SETTLING", () => {
  const m = node("mgr", "manager", det("idle", 45), null);
  const w = node("mgr-w", "worker", null, null, "stopped"); // unknown duration stopped counts as long
  assert.equal(judgeSubtree(m, [w], TH).verdict, "QUIESCENT");
  const recent = node("mgr-r", "worker", det("idle", 5), sm("idle"));
  assert.equal(judgeSubtree(m, [w, recent], TH).verdict, "SETTLING");
  const unk = node("mgr", "manager", null, null);
  assert.equal(judgeSubtree(unk, [], TH).verdict, "UNKNOWN");
});

test("escalation delivery failed long enough → STALLED", () => {
  const m = node("mgr", "manager", det("idle", 1), null);
  const w = node("mgr-a", "worker", det("waiting", 20), sm("waiting", {
    waitingStatus: "escalated", waitingSince: NOW - 20 * MIN, escalation: { at: NOW, reason: "r", file: null, delivery: "failed" },
  }));
  assert.equal(judgeSubtree(m, [w], TH).verdict, "STALLED");
});

test("parseOnlyFilter", () => {
  assert.deepEqual([...parseOnlyFilter("stalled, awaiting-human,quiescent")!], ["STALLED", "AWAITING-HUMAN", "QUIESCENT"]);
  assert.equal(parseOnlyFilter(undefined), null);
  assert.throws(() => parseOnlyFilter("nope"));
});

test("report: unassigned lists detector/smon sessions outside any tree", () => {
  const detector = {
    sessions: new Map<string, DetectorSessionState>([
      ["mgr", { ...det("active", 1), session: "mgr" }],
      ["orphan", { ...det("idle", 3), session: "orphan" }],
      ["dead", { ...det("idle", 3, true), session: "dead" }],
      ["sbot-mgr-approver", { ...det("active", 1), session: "sbot-mgr-approver" }],
    ]),
    lastEventAt: NOW - 1000, lastRun: "r", linesRead: 3, linesSkipped: 0,
  };
  const rep = buildStatusReport(
    [{ manager: { name: "mgr", status: "running" }, workers: [] }],
    {
      detector, detectorFiles: ["a"], detectorDir: "/d",
      smon: { sessions: new Map(), roles: new Map(), freshFiles: [], staleFiles: [], badFiles: [] }, smonDir: "/s",
      edges: [], edgesOk: true,
    },
    TH, NOW, new Set(["mgr"]), new Set(["mgr", "orphan", "sbot-mgr-approver"]),
  );
  assert.deepEqual(rep.unassigned.map((n) => n.name), ["orphan"]);
  assert.equal(rep.trees[0].verdict, "RUNNING");
  const text = renderStatusText(rep, true);
  assert.match(text, /mgr \(manager\) \[active\] active 1m/);
  assert.match(text, /⇒ RUNNING/);
  assert.match(text, /unassigned/);
  assert.match(text, /self-watch: 0\/1 managers/);
});

test("rule 3+4: sbot approvers excluded from trees; self-watch footer count", () => {
  const smonEntry = sm("idle", { session: "mgr", role: "self-watch" });
  const rep = buildStatusReport(
    [
      { manager: { name: "mgr", status: "running" }, workers: [{ name: "sbot-mgr-w-approver", status: "running" }, { name: "mgr-w", status: "running" }] },
      { manager: { name: "other", status: "running" }, workers: [] },
    ],
    {
      detector: emptyReplay(), detectorFiles: [], detectorDir: "/d",
      smon: {
        sessions: new Map([["mgr", smonEntry]]),
        roles: new Map([["mgr", new Set(["primary", "self-watch"])]]),
        freshFiles: [1], staleFiles: [], badFiles: [],
      },
      smonDir: "/s", edges: [], edgesOk: true,
    },
    TH, NOW, new Set(["mgr", "other"]), new Set(),
  );
  assert.deepEqual(rep.trees[0].workers.map((w) => w.name), ["mgr-w"]);
  assert.equal(rep.trees[0].manager.selfWatch, true);
  assert.deepEqual(rep.sources.selfWatch, { managers: 1, total: 2, names: ["mgr"] });
  assert.match(renderStatusText(rep, true), /self-watch: 1\/2 managers/);
  assert.ok(SBOT_APPROVER_RE.test("sbot-token-mgr-approver"));
  assert.ok(!SBOT_APPROVER_RE.test("sbot-approver"));
});
