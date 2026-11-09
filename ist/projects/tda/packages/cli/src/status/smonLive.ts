/**
 * Read-only reader for smon live state files (~/.ist/smon/live/<pid>.json).
 * Contract owner: @ist/smon-core dist/liveState.d.ts (schema v1). We never write.
 */

import * as fs from "fs";
import * as path from "path";

export const SMON_STALE_AFTER_MS = 30_000;

export type SmonState = "idle" | "working" | "waiting" | "stopped";
export type SmonWaitingStatus = "judging" | "escalated" | "pending";

export interface SmonEscalation {
  at: number;
  reason: string;
  file: string | null;
  delivery: "queued" | "delivered" | "failed";
}

export interface SmonSessionEntry {
  session: string;
  role: string;
  state: SmonState;
  waitingSince: number | null;
  waitingStatus: SmonWaitingStatus | null;
  escalation: SmonEscalation | null;
  botJudging: boolean;
  lastUpdated: number;
  /** pid of the daemon file this came from. */
  daemonPid: number;
}

export interface SmonLiveFile {
  pid: number;
  lastUpdated: number;
  sessions: SmonSessionEntry[];
}

export interface SmonLiveResult {
  /** session → best entry over all fresh files/roles. */
  sessions: Map<string, SmonSessionEntry>;
  /** session → every role it is watched under (primary | approve | self-watch) in fresh files. */
  roles: Map<string, Set<string>>;
  freshFiles: number[];
  staleFiles: number[];
  badFiles: string[];
}

/** Parse one live file's JSON text. Returns null on malformed content. Pure. */
export function parseSmonLiveFile(text: string): SmonLiveFile | null {
  let d: any;
  try {
    d = JSON.parse(text);
  } catch {
    return null;
  }
  if (!d || typeof d !== "object" || typeof d.pid !== "number" || typeof d.lastUpdated !== "number") return null;
  if (!Array.isArray(d.sessions)) return null;
  const sessions: SmonSessionEntry[] = [];
  for (const s of d.sessions) {
    if (!s || typeof s.session !== "string" || typeof s.state !== "string") continue;
    sessions.push({
      session: s.session,
      role: typeof s.role === "string" ? s.role : "primary",
      state: s.state,
      waitingSince: typeof s.waitingSince === "number" ? s.waitingSince : null,
      waitingStatus: s.waitingStatus ?? null,
      escalation: s.escalation && typeof s.escalation === "object" ? s.escalation : null,
      botJudging: !!s.botJudging,
      lastUpdated: typeof s.lastUpdated === "number" ? s.lastUpdated : d.lastUpdated,
      daemonPid: d.pid,
    });
  }
  return { pid: d.pid, lastUpdated: d.lastUpdated, sessions };
}

export function isSmonFileFresh(f: SmonLiveFile, now: number, isAlive: (pid: number) => boolean): boolean {
  return isAlive(f.pid) && now - f.lastUpdated < SMON_STALE_AFTER_MS;
}

/** Information score: higher = more informative entry for the same session. */
function infoScore(e: SmonSessionEntry): number {
  let score = 0;
  if (e.state === "waiting") score += 100;
  else if (e.state === "working") score += 60;
  else if (e.state === "idle") score += 40;
  else score += 10; // stopped
  if (e.waitingStatus === "escalated") score += 30;
  else if (e.waitingStatus === "judging") score += 20;
  else if (e.waitingStatus === "pending") score += 10;
  if (e.escalation) score += 5;
  if (e.botJudging) score += 3;
  if (e.role === "primary") score += 1;
  return score;
}

/** Merge fresh files → best entry per session. Pure. */
export function mergeSmonFiles(files: SmonLiveFile[]): Map<string, SmonSessionEntry> {
  const out = new Map<string, SmonSessionEntry>();
  for (const f of files) {
    for (const e of f.sessions) {
      const prev = out.get(e.session);
      if (!prev) {
        out.set(e.session, e);
        continue;
      }
      const a = infoScore(e);
      const b = infoScore(prev);
      if (a > b || (a === b && e.lastUpdated > prev.lastUpdated)) out.set(e.session, e);
    }
  }
  return out;
}

/** session → roles it appears under across files. Pure. */
export function collectSmonRoles(files: SmonLiveFile[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const f of files) {
    for (const e of f.sessions) {
      let s = out.get(e.session);
      if (!s) out.set(e.session, (s = new Set()));
      s.add(e.role);
    }
  }
  return out;
}

export function resolveSmonLiveDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.SMON_LIVE_DIR ?? path.join(env.HOME ?? "", ".ist", "smon", "live");
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

/** IO: read all live files from `dir`. Never throws. */
export function loadSmonLive(dir: string, now = Date.now(), isAlive = pidAlive): SmonLiveResult {
  const res: SmonLiveResult = { sessions: new Map(), roles: new Map(), freshFiles: [], staleFiles: [], badFiles: [] };
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return res;
  }
  const fresh: SmonLiveFile[] = [];
  for (const n of names) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(dir, n), "utf-8");
    } catch {
      res.badFiles.push(n);
      continue;
    }
    const f = parseSmonLiveFile(text);
    if (!f) {
      res.badFiles.push(n);
      continue;
    }
    if (isSmonFileFresh(f, now, isAlive)) {
      fresh.push(f);
      res.freshFiles.push(f.pid);
    } else {
      res.staleFiles.push(f.pid);
    }
  }
  res.sessions = mergeSmonFiles(fresh);
  res.roles = collectSmonRoles(fresh);
  return res;
}
