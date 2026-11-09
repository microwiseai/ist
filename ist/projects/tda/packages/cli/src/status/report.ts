/**
 * Glue for `itda tree --status`: join sources (pure `buildStatusReport`) and render.
 */

import type { DetectorReplay } from "./detectorEvents";
import type { SmonLiveResult } from "./smonLive";
import type { MessengerEdge } from "./messengerEdges";
import {
  computeNodeStatus,
  fmtDuration,
  judgeSubtree,
  nodeLabel,
  SBOT_APPROVER_RE,
  NodeStatus,
  SubtreeStatus,
  Thresholds,
  TmuxStatus,
  Verdict,
} from "./judge";

export interface TreeSession {
  name: string;
  status: TmuxStatus;
}

export interface TreeInput {
  manager: TreeSession;
  workers: TreeSession[];
}

export interface StatusSources {
  detector: DetectorReplay;
  detectorFiles: string[];
  detectorDir: string;
  detectorError?: string;
  smon: SmonLiveResult;
  smonDir: string;
  edges: MessengerEdge[];
  edgesOk: boolean;
}

export interface SubtreeReport extends SubtreeStatus {
  manager: NodeStatus;
  workers: NodeStatus[];
}

export interface StatusReport {
  generatedAt: string;
  thresholds: { stallMin: number; quietMin: number };
  sources: {
    detector: { dir: string; files: string[]; lastEventAt: string | null; stale: boolean; error?: string };
    smon: { dir: string; freshFiles: number; staleFiles: number; badFiles: number };
    messenger: { ok: boolean; edges: MessengerEdge[] };
    /** displayed managers watched by an smon self-watch monitor. */
    selfWatch: { managers: number; total: number; names: string[] };
  };
  trees: SubtreeReport[];
  unassigned: NodeStatus[];
}

/** Detector heartbeats every 60s; > 3 min of silence = daemon probably down. */
export const DETECTOR_STALE_MS = 3 * 60_000;

/**
 * Pure join.
 * @param knownNames every session name that belongs to some tree (all managers + their workers,
 *                   independent of display filters) — used for the "unassigned" list.
 * @param runningSet tmux-running IST session names (for unassigned nodes)
 */
export function buildStatusReport(
  trees: TreeInput[],
  src: StatusSources,
  th: Thresholds,
  now: number,
  knownNames: Set<string>,
  runningSet: Set<string>,
): StatusReport {
  const node = (s: TreeSession, role: NodeStatus["role"]) => {
    const roles = src.smon.roles.get(s.name);
    return computeNodeStatus(
      {
        name: s.name,
        role,
        tmux: s.status,
        detector: src.detector.sessions.get(s.name) ?? null,
        smon: src.smon.sessions.get(s.name) ?? null,
        smonRoles: roles ? [...roles].sort() : undefined,
      },
      src.edges,
      now,
    );
  };
  const notSbot = (name: string) => !SBOT_APPROVER_RE.test(name);

  const out: SubtreeReport[] = trees
    .filter(({ manager }) => notSbot(manager.name))
    .map(({ manager, workers }) => {
      const m = node(manager, "manager");
      const ws = workers.filter((w) => notSbot(w.name)).map((w) => node(w, "worker"));
      return { manager: m, workers: ws, ...judgeSubtree(m, ws, th) };
    });

  const candidates = new Set<string>();
  for (const [name, d] of src.detector.sessions) if (!d.ended) candidates.add(name);
  for (const name of src.smon.sessions.keys()) candidates.add(name);
  const unassigned = [...candidates]
    .filter((n) => !knownNames.has(n) && notSbot(n))
    .sort()
    .map((n) => node({ name: n, status: runningSet.has(n) ? "running" : "stopped" }, "unassigned"));

  const last = src.detector.lastEventAt;
  return {
    generatedAt: new Date(now).toISOString(),
    thresholds: { stallMin: th.stallMs / 60_000, quietMin: th.quietMs / 60_000 },
    sources: {
      detector: {
        dir: src.detectorDir,
        files: src.detectorFiles,
        lastEventAt: last !== null ? new Date(last).toISOString() : null,
        stale: last === null || now - last > DETECTOR_STALE_MS,
        error: src.detectorError,
      },
      smon: {
        dir: src.smonDir,
        freshFiles: src.smon.freshFiles.length,
        staleFiles: src.smon.staleFiles.length,
        badFiles: src.smon.badFiles.length,
      },
      messenger: { ok: src.edgesOk, edges: src.edges },
      selfWatch: {
        managers: out.filter((t) => t.manager.selfWatch).length,
        total: out.length,
        names: out.filter((t) => t.manager.selfWatch).map((t) => t.manager.name),
      },
    },
    trees: out,
    unassigned,
  };
}

// ---------- rendering ----------

const C = {
  green: "\x1b[32m",
  gray: "\x1b[90m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  bold: "\x1b[1m",
  reset: "\x1b[0m",
};

const VERDICT_COLOR: Record<Verdict, string> = {
  STALLED: C.red + C.bold,
  "AWAITING-HUMAN": C.yellow + C.bold,
  RUNNING: C.green,
  SETTLING: C.cyan,
  QUIESCENT: C.gray + C.bold,
  UNKNOWN: C.gray,
};

function stateColor(n: NodeStatus): string {
  if (n.state === "active" || n.state === "waiting:judging") return C.green;
  if (n.state === "blocked-on") return C.cyan;
  if (n.state.startsWith("waiting:")) return C.yellow;
  return C.gray;
}

function tmuxTag(n: NodeStatus): string {
  return n.tmux === "running" ? `${C.green}[active]${C.reset}` : `${C.gray}[inactive]${C.reset}`;
}

/** Compact "det=… smon=…" raw-source annotation so disagreements stay visible. */
function sourcesTag(n: NodeStatus): string {
  const det = n.detector ? (n.detector.ended ? "ended" : n.detector.state) : "-";
  let sm = "-";
  if (n.smon) {
    sm = n.smon.state;
    if (n.smon.waitingStatus) sm += `/${n.smon.waitingStatus}`;
    if (n.smon.roles.some((r) => r !== "primary")) sm += `[${n.smon.roles.join(",")}]`;
    if (n.smon.escalation) sm += `(esc:${n.smon.escalation.delivery})`;
  }
  const mm = n.mismatch ? ` ${C.yellow}!${n.mismatch}${C.reset}` : "";
  return `${C.gray}det=${det} smon=${sm}${C.reset}${mm}`;
}

function nodeLine(n: NodeStatus): string {
  const st = `${stateColor(n)}${nodeLabel(n)} ${fmtDuration(n.durationMs)}${C.reset}`;
  return `${tmuxTag(n)} ${st}  ${sourcesTag(n)}`;
}

export function renderStatusText(rep: StatusReport, plain = false): string {
  const lines: string[] = [];
  for (const t of rep.trees) {
    const vc = VERDICT_COLOR[t.verdict];
    lines.push(`${t.manager.name} (manager) ${nodeLine(t.manager)}`);
    lines.push(`  ⇒ ${vc}${t.verdict}${C.reset}${t.reasons.length ? ": " + t.reasons.map((r) => (r.node === "*" ? r.why : `${r.node} ${r.why}`)).join("; ") : ""}`);
    if (t.workers.length === 0) {
      lines.push(`${C.gray}└── (no workers)${C.reset}`);
    } else {
      t.workers.forEach((w, i) => {
        const prefix = i === t.workers.length - 1 ? "└──" : "├──";
        lines.push(`${prefix} ${w.name} (worker) ${nodeLine(w)}`);
      });
    }
    lines.push("");
  }
  if (rep.unassigned.length > 0) {
    lines.push(`${C.gray}unassigned (in detector/smon, not in any tree):${C.reset}`);
    for (const n of rep.unassigned) lines.push(`  ${n.name} ${nodeLine(n)}`);
    lines.push("");
  }
  const d = rep.sources.detector;
  const notes: string[] = [];
  notes.push(`stall=${rep.thresholds.stallMin}m quiet=${rep.thresholds.quietMin}m`);
  notes.push(`detector: ${d.files.length} file(s)${d.stale ? ` ${C.yellow}STALE/absent${C.reset}` : ""}${d.error ? ` (${d.error})` : ""}`);
  notes.push(`smon: ${rep.sources.smon.freshFiles} fresh/${rep.sources.smon.staleFiles} stale`);
  const sw = rep.sources.selfWatch;
  notes.push(`self-watch: ${sw.total > 0 && sw.managers === 0 ? C.yellow : ""}${sw.managers}/${sw.total} managers${C.reset}${C.gray}`);
  notes.push(`messenger: ${rep.sources.messenger.ok ? `${rep.sources.messenger.edges.length} send(s) in flight` : "unavailable"}`);
  lines.push(`${C.gray}${notes.join(" · ")}${C.reset}`);
  const text = lines.join("\n");
  return plain ? text.replace(/\x1b\[[0-9;]*m/g, "") : text;
}
