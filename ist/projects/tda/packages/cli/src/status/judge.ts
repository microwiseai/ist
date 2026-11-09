/**
 * Subtree work-status verdict (phase 1: state values only). All pure.
 *
 * Node effective state is derived from (tmux running?) + detector replay +
 * smon live entry + messenger edges. Subtree verdict = manager + its workers.
 */

import type { DetectorSessionState } from "./detectorEvents";
import type { SmonSessionEntry } from "./smonLive";
import type { MessengerEdge } from "./messengerEdges";

export type TmuxStatus = "running" | "stopped" | "archived";

export type EffectiveState =
  | "active"
  | "blocked-on"
  | "waiting:judging"
  | "waiting:escalated"
  | "waiting:pending"
  | "waiting:unwatched"
  | "idle"
  | "stopped"
  | "unknown";

export type Verdict = "STALLED" | "AWAITING-HUMAN" | "RUNNING" | "QUIESCENT" | "SETTLING" | "UNKNOWN";

export const VERDICT_PRIORITY: Verdict[] = ["STALLED", "AWAITING-HUMAN", "RUNNING", "SETTLING", "QUIESCENT", "UNKNOWN"];

export interface NodeInput {
  name: string;
  role: "manager" | "worker" | "unassigned";
  tmux: TmuxStatus;
  detector: DetectorSessionState | null;
  smon: SmonSessionEntry | null;
  /** all smon roles this session is watched under (optional). */
  smonRoles?: string[];
}

/** smon-core sessionSource excludes these from monitoring; their work shows as the target's botJudging. */
export const SBOT_APPROVER_RE = /^sbot-.+-approver$/;

export interface NodeStatus {
  name: string;
  role: "manager" | "worker" | "unassigned";
  tmux: TmuxStatus;
  detector: { state: string; since: number; ended: boolean } | null;
  smon: {
    state: string;
    waitingStatus: string | null;
    waitingSince: number | null;
    escalation: SmonSessionEntry["escalation"];
    botJudging: boolean;
    role: string;
    roles: string[];
  } | null;
  /** watched by an smon self-watch monitor. */
  selfWatch: boolean;
  /** smon not watching this session (no fresh live file lists it). */
  unwatched: boolean;
  state: EffectiveState;
  /** epoch ms the effective state began; null = unknown (treated as "long ago" for stopped). */
  since: number | null;
  durationMs: number | null;
  blockedOn?: string;
  /** Sources disagree (e.g. tmux running but smon says stopped). */
  mismatch?: string;
}

export interface Thresholds {
  stallMs: number;
  quietMs: number;
}

export interface Reason {
  node: string;
  why: string;
}

export interface SubtreeStatus {
  verdict: Verdict;
  reasons: Reason[];
  /** reasons for every verdict level found (for --json consumers). */
  allReasons: Partial<Record<Verdict, Reason[]>>;
}

/** Derive one node's effective state. Pure. */
export function computeNodeStatus(n: NodeInput, edges: MessengerEdge[], now: number): NodeStatus {
  const det = n.detector;
  const sm = n.smon;
  const out: NodeStatus = {
    name: n.name,
    role: n.role,
    tmux: n.tmux,
    detector: det ? { state: det.state, since: det.since, ended: det.ended } : null,
    smon: sm
      ? {
          state: sm.state,
          waitingStatus: sm.waitingStatus,
          waitingSince: sm.waitingSince,
          escalation: sm.escalation,
          botJudging: sm.botJudging,
          role: sm.role,
          roles: n.smonRoles ?? [sm.role],
        }
      : null,
    selfWatch: (n.smonRoles ?? (sm ? [sm.role] : [])).includes("self-watch"),
    unwatched: !sm,
    state: "unknown",
    since: null,
    durationMs: null,
  };

  const detLive = det && !det.ended ? det : null;

  if (n.tmux !== "running") {
    out.state = "stopped";
    out.since = det?.ended ? det.endedAt : null;
    if (detLive && detLive.state !== "unknown") out.mismatch = `tmux ${n.tmux} but detector ${detLive.state}`;
  } else if (sm && sm.state === "waiting") {
    const ws = sm.waitingStatus ?? "pending";
    out.state = `waiting:${ws}` as EffectiveState;
    out.since = sm.waitingSince ?? (detLive?.state === "waiting" ? detLive.since : null);
  } else if (sm && sm.state === "working") {
    out.state = "active";
    out.since = detLive?.state === "active" ? detLive.since : null;
  } else if (sm && sm.state === "idle") {
    out.state = "idle";
    out.since = detLive?.state === "idle" ? detLive.since : null;
    if (detLive && detLive.state !== "idle" && detLive.state !== "unknown") {
      out.mismatch = `smon idle, detector ${detLive.state}`;
    }
  } else {
    // smon absent (unwatched) or smon says "stopped" while tmux runs → detector decides.
    if (sm && sm.state === "stopped") out.mismatch = "tmux running but smon stopped";
    if (detLive && detLive.state !== "unknown") {
      if (detLive.state === "waiting") {
        // smon-stopped is treated as "nobody handling it" too.
        out.state = "waiting:unwatched";
      } else {
        out.state = detLive.state;
      }
      out.since = detLive.since;
    } else {
      out.state = "unknown";
      out.since = detLive ? detLive.since : null;
    }
  }

  if (out.state === "active") {
    const e = edges.find((x) => x.from === n.name);
    if (e) {
      out.state = "blocked-on";
      out.blockedOn = e.to;
      out.since = e.startedAt;
    }
  }

  out.durationMs = out.since !== null ? Math.max(0, now - out.since) : null;
  return out;
}

/** Duration ≥ threshold; unknown duration counts as long for stopped, short otherwise. */
function atLeast(n: NodeStatus, ms: number): boolean {
  if (n.durationMs === null) return n.state === "stopped";
  return n.durationMs >= ms;
}

export function fmtDuration(ms: number | null): string {
  if (ms === null) return "?";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${m % 60 ? `${m % 60}m` : ""}`;
  return `${Math.floor(h / 24)}d`;
}

function label(n: NodeStatus): string {
  return n.state === "blocked-on" ? `blocked-on:${n.blockedOn}` : n.state;
}

/**
 * Subtree verdict. Pure.
 * Priority: STALLED > AWAITING-HUMAN > RUNNING > SETTLING > QUIESCENT > UNKNOWN.
 * - STALLED: any node (manager or worker) waiting:pending|unwatched ≥ stall — for a manager
 *   without smon self-watch that wait has no resolver; escalation delivery failed ≥ stall;
 *   blocked-on target idle/stopped ≥ stall (or the send itself stuck ≥ stall).
 * - AWAITING-HUMAN: waiting:escalated (not failed).
 * - RUNNING: any active / blocked-on / waiting:judging; short (< stall) waits.
 * - QUIESCENT: every node idle/stopped ≥ quiet ("check needed": done or stuck — phase 2).
 * - SETTLING: every node idle/stopped but some < quiet.
 * - UNKNOWN: no usable state at all.
 */
export function judgeSubtree(manager: NodeStatus, workers: NodeStatus[], th: Thresholds): SubtreeStatus {
  const nodes = [manager, ...workers];
  const byName = new Map(nodes.map((n) => [n.name, n]));
  const r: Partial<Record<Verdict, Reason[]>> = {};
  const add = (v: Verdict, node: NodeStatus, why: string) => {
    (r[v] ??= []).push({ node: node.name, why });
  };

  for (const n of nodes) {
    const d = fmtDuration(n.durationMs);
    const isManager = n === manager;
    switch (n.state) {
      case "waiting:escalated": {
        const delivery = n.smon?.escalation?.delivery;
        if (delivery === "failed" && atLeast(n, th.stallMs)) add("STALLED", n, `escalation delivery failed, waiting ${d}`);
        else add("AWAITING-HUMAN", n, `escalated (${delivery ?? "?"}) ${d}`);
        break;
      }
      case "waiting:pending":
      case "waiting:unwatched": {
        // Same rule for managers and workers: nobody (rule/bot) is resolving it.
        // An unwatched manager wait has no resolver at all (no smon self-watch).
        const why = isManager && n.state === "waiting:unwatched" ? `manager waiting, no smon self-watch, ${d}` : `${n.state} ${d}`;
        if (atLeast(n, th.stallMs)) add("STALLED", n, why);
        else add("RUNNING", n, `${why} (<stall)`);
        break;
      }
      case "waiting:judging":
        add("RUNNING", n, `sbot judging ${d}`);
        break;
      case "blocked-on": {
        const t = n.blockedOn ? byName.get(n.blockedOn) : undefined;
        if (t && (t.state === "idle" || t.state === "stopped") && atLeast(t, th.stallMs)) {
          add("STALLED", n, `blocked-on ${t.name} which is ${t.state} ${fmtDuration(t.durationMs)}`);
        } else if (atLeast(n, th.stallMs)) {
          add("STALLED", n, `send to ${n.blockedOn} stuck ${d}`);
        } else {
          add("RUNNING", n, `sending to ${n.blockedOn} ${d}`);
        }
        break;
      }
      case "active":
        add("RUNNING", n, `active ${d}`);
        break;
      case "idle":
      case "stopped":
        if (atLeast(n, th.quietMs)) add("QUIESCENT", n, `${n.state} ${d}`);
        else add("SETTLING", n, `${n.state} ${d}`);
        break;
      case "unknown":
        add("UNKNOWN", n, "no state");
        break;
    }
  }

  const known = nodes.filter((n) => n.state !== "unknown");
  let verdict: Verdict = "UNKNOWN";
  for (const v of VERDICT_PRIORITY) {
    if (!r[v]?.length) continue;
    if (v === "QUIESCENT") {
      // only if every known node is quiet
      if (known.length > 0 && known.every((n) => (n.state === "idle" || n.state === "stopped") && atLeast(n, th.quietMs))) {
        verdict = v;
        break;
      }
      continue;
    }
    verdict = v;
    break;
  }
  // QUIESCENT reasons are noise; summarise.
  let reasons = r[verdict] ?? [];
  if (verdict === "QUIESCENT") {
    const longest = [...known].sort((a, b) => (a.durationMs ?? Infinity) - (b.durationMs ?? Infinity))[0];
    reasons = [{ node: "*", why: `all ${known.length} node(s) idle/stopped; most recent ${longest.name} ${label(longest)} ${fmtDuration(longest.durationMs)} — check: done or stuck?` }];
  }
  return { verdict, reasons, allReasons: r };
}

export function parseOnlyFilter(s: string | undefined): Set<Verdict> | null {
  if (!s) return null;
  const out = new Set<Verdict>();
  for (const part of s.split(",")) {
    const p = part.trim().toUpperCase().replace(/_/g, "-");
    if (!p) continue;
    const v = (p === "AWAITING" || p === "HUMAN" ? "AWAITING-HUMAN" : p) as Verdict;
    if (!VERDICT_PRIORITY.includes(v)) throw new Error(`Unknown verdict in --only: ${part}`);
    out.add(v);
  }
  return out;
}

export { label as nodeLabel };
