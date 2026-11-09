/**
 * Read-only replay of the detector event log (JSONL, one file per UTC day).
 * Format owner: @ist/detector-agent (dist/event-log.js). We never write here.
 */

import * as fs from "fs";
import * as path from "path";

export type DetectorState = "active" | "idle" | "waiting" | "unknown";

export interface DetectorSessionState {
  session: string;
  /** Current state; "unknown" when seen (snapshot/session_new) but no status transition yet. */
  state: DetectorState;
  /** Epoch ms since which `state` holds (best known). */
  since: number;
  /** True when the last lifecycle event was session_ended. */
  ended: boolean;
  endedAt: number | null;
  endReason: string | null;
}

export interface DetectorReplay {
  sessions: Map<string, DetectorSessionState>;
  /** ts of the last line of any kind (incl. heartbeat), epoch ms; null if none. */
  lastEventAt: number | null;
  /** run id of the last line. */
  lastRun: string | null;
  linesRead: number;
  linesSkipped: number;
}

const STATES = new Set(["active", "idle", "waiting"]);

export function emptyReplay(): DetectorReplay {
  return { sessions: new Map(), lastEventAt: null, lastRun: null, linesRead: 0, linesSkipped: 0 };
}

/**
 * Apply JSONL text (one daily file) to a replay, in order. Pure apart from
 * mutating `acc`. Broken lines / NUL padding are skipped.
 *
 * Rules:
 * - daemon_start (or a change of `run`): sessions not re-announced by the new run
 *   are kept but their state becomes "unknown" since the restart (the new daemon
 *   re-emits snapshot for live sessions).
 * - snapshot / session_new: session is alive; state unknown until first status.
 * - status: state = to, since = ts. If the prior state was unknown, `from` is
 *   ignored (we cannot know when it began).
 * - session_ended: ended = true.
 */
export function applyDetectorLines(acc: DetectorReplay, text: string): DetectorReplay {
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\u0000/g, "").trim();
    if (!line) continue;
    let rec: any;
    try {
      rec = JSON.parse(line);
    } catch {
      acc.linesSkipped++;
      continue;
    }
    if (!rec || typeof rec !== "object" || typeof rec.event !== "string") {
      acc.linesSkipped++;
      continue;
    }
    const ts = Date.parse(rec.ts);
    if (!Number.isFinite(ts)) {
      acc.linesSkipped++;
      continue;
    }
    acc.linesRead++;
    acc.lastEventAt = acc.lastEventAt === null ? ts : Math.max(acc.lastEventAt, ts);

    const run = typeof rec.run === "string" ? rec.run : null;
    if (rec.event === "daemon_start" || (run && acc.lastRun && run !== acc.lastRun)) {
      for (const s of acc.sessions.values()) {
        if (!s.ended) {
          s.state = "unknown";
          s.since = ts;
        }
      }
    }
    if (run) acc.lastRun = run;

    const name = typeof rec.session === "string" ? rec.session : "";
    if (!name) continue; // heartbeat / daemon_start

    let s = acc.sessions.get(name);
    switch (rec.event) {
      case "snapshot":
      case "session_new":
        if (!s || s.ended) {
          s = { session: name, state: "unknown", since: ts, ended: false, endedAt: null, endReason: null };
          acc.sessions.set(name, s);
        }
        break;
      case "status": {
        const to = rec.to;
        if (!STATES.has(to)) break;
        if (!s || s.ended) {
          s = { session: name, state: to, since: ts, ended: false, endedAt: null, endReason: null };
          acc.sessions.set(name, s);
        } else if (s.state !== to) {
          s.state = to;
          s.since = ts;
        }
        break;
      }
      case "session_ended":
        if (!s) {
          s = { session: name, state: "unknown", since: ts, ended: true, endedAt: ts, endReason: null };
          acc.sessions.set(name, s);
        }
        s.ended = true;
        s.endedAt = ts;
        s.endReason = typeof rec.reason === "string" ? rec.reason : null;
        break;
      default:
        break;
    }
  }
  return acc;
}

export function resolveDetectorEventsDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.IST_DETECTOR_EVENTS_DIR) return env.IST_DETECTOR_EVENTS_DIR;
  const base = env.IST_LOG_DIR ?? `${env.HOME}/.ist/logs`;
  return path.join(base, "detector-events");
}

const FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

/**
 * Pick files to replay: newest-first walk until a file containing daemon_start is
 * included (state is fully rebuilt from there), at least `minFiles`, at most `maxFiles`.
 * Returned oldest-first. Pure (takes names + a predicate).
 */
export function pickDetectorFiles(
  names: string[],
  hasDaemonStart: (name: string) => boolean,
  minFiles = 2,
  maxFiles = 7,
): string[] {
  const sorted = names.filter((n) => FILE_RE.test(n)).sort().reverse();
  const picked: string[] = [];
  for (const n of sorted) {
    picked.push(n);
    if (picked.length >= maxFiles) break;
    if (picked.length >= minFiles && hasDaemonStart(n)) break;
  }
  return picked.reverse();
}

/** IO: replay recent daily files from `dir`. Never throws. */
export function loadDetectorReplay(dir: string): { replay: DetectorReplay; files: string[]; error?: string } {
  const replay = emptyReplay();
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return { replay, files: [], error: e instanceof Error ? e.message : String(e) };
  }
  const cache = new Map<string, string>();
  const read = (n: string): string => {
    if (!cache.has(n)) {
      try {
        cache.set(n, fs.readFileSync(path.join(dir, n), "utf-8"));
      } catch {
        cache.set(n, "");
      }
    }
    return cache.get(n)!;
  };
  const files = pickDetectorFiles(names, (n) => read(n).includes('"event":"daemon_start"'));
  for (const f of files) applyDetectorLines(replay, read(f));
  return { replay, files };
}
