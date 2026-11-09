/**
 * "Who is waiting on whom": find in-flight `imessenger send <target>` processes
 * and attribute each to the tmux session it runs under.
 *
 * Sender identification: walk the process's ppid chain until a tmux pane's
 * root pid (`tmux list-panes -a -F '#{pane_pid} #{session_name}'`) is hit;
 * that pane's session (ist--<name>) is the sender. An explicit `--from` wins.
 * Any failure → no edges (degrade).
 *
 * Note: `imessenger send` returns after delivery (with verify/retry), so these
 * edges are short-lived; a long-lived one means the send itself is stuck.
 */

import * as fs from "fs";
import { execSync } from "child_process";

export interface ProcInfo {
  pid: number;
  ppid: number;
  /** seconds since the process started */
  etimes: number;
  argv: string[];
}

export interface MessengerEdge {
  from: string;
  to: string;
  pid: number;
  /** epoch ms the send process started */
  startedAt: number;
}

const BIN_NAMES = new Set(["imessenger", "messenger", "messenger-cli"]);

function base(p: string): string {
  const i = p.lastIndexOf("/");
  return i === -1 ? p : p.slice(i + 1);
}

function isMessengerBin(arg: string): boolean {
  if (BIN_NAMES.has(base(arg))) return true;
  return /messenger-cli\/dist\/cli\.js$/.test(arg);
}

/**
 * If argv is a messenger send invocation, return {target, from?}. Only looks at
 * the first few argv slots (interpreter + script), so free text that merely
 * mentions "imessenger send" (e.g. inside a system prompt) never matches. Pure.
 */
export function parseSendArgv(argv: string[]): { target: string; from?: string } | null {
  for (let i = 0; i < Math.min(3, argv.length - 1); i++) {
    if (!isMessengerBin(argv[i]) || argv[i + 1] !== "send") continue;
    const rest = argv.slice(i + 2);
    let from: string | undefined;
    const positional: string[] = [];
    for (let j = 0; j < rest.length; j++) {
      if (rest[j] === "--from") {
        from = rest[j + 1];
        j++;
      } else if (rest[j] === "--skip-verify") {
        // flag
      } else {
        positional.push(rest[j]);
      }
    }
    if (positional.length === 0) return null;
    return { target: positional[0], from };
  }
  return null;
}

/** Strip the IST tmux prefix. */
export function istSessionName(tmuxName: string): string {
  return tmuxName.startsWith("ist--") ? tmuxName.slice(5) : tmuxName;
}

/**
 * Build edges. Pure.
 * @param procs        process table
 * @param paneSessions pane root pid → tmux session name
 */
export function buildMessengerEdges(procs: ProcInfo[], paneSessions: Map<number, string>, now: number): MessengerEdge[] {
  const byPid = new Map<number, ProcInfo>();
  for (const p of procs) byPid.set(p.pid, p);
  const edges: MessengerEdge[] = [];
  const seen = new Set<string>();

  // A shim (`sh imessenger send …`) execs node with the same argv tail; the
  // child/parent pair would double count — keep the outermost.
  const sendPids = new Set<number>();
  const parsed = new Map<number, { target: string; from?: string }>();
  for (const p of procs) {
    const r = parseSendArgv(p.argv);
    if (r) {
      sendPids.add(p.pid);
      parsed.set(p.pid, r);
    }
  }

  for (const [pid, r] of parsed) {
    const p = byPid.get(pid)!;
    if (sendPids.has(p.ppid)) continue; // inner of a shim pair
    let from = r.from ? istSessionName(r.from) : undefined;
    if (!from) {
      let cur: ProcInfo | undefined = p;
      for (let hops = 0; cur && hops < 64; hops++) {
        const s = paneSessions.get(cur.pid);
        if (s) {
          from = istSessionName(s);
          break;
        }
        cur = byPid.get(cur.ppid);
      }
    }
    if (!from) continue;
    const to = istSessionName(r.target);
    const key = `${from}\u0000${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ from, to, pid, startedAt: now - p.etimes * 1000 });
  }
  return edges;
}

/** IO: collect process table + pane map, build edges. Never throws. */
export function loadMessengerEdges(now = Date.now()): { edges: MessengerEdge[]; ok: boolean; error?: string } {
  try {
    const ps = execSync("ps -eo pid=,ppid=,etimes=", { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] });
    const procs: ProcInfo[] = [];
    for (const line of ps.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]);
      let argv: string[] = [];
      try {
        const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8");
        argv = raw.split("\u0000").filter((a, i, arr) => !(a === "" && i === arr.length - 1));
      } catch {
        // process gone or no /proc (non-Linux) — keep for ancestry only
      }
      procs.push({ pid, ppid: Number(m[2]), etimes: Number(m[3]), argv });
    }
    const panes = new Map<number, string>();
    try {
      const out = execSync("tmux list-panes -a -F '#{pane_pid} #{session_name}' 2>/dev/null", {
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
      });
      for (const line of out.split("\n")) {
        const m = /^(\d+)\s+(\S+)/.exec(line.trim());
        if (m) panes.set(Number(m[1]), m[2]);
      }
    } catch {
      // no tmux server
    }
    return { edges: buildMessengerEdges(procs, panes, now), ok: true };
  } catch (e) {
    return { edges: [], ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
