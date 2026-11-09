#!/usr/bin/env node

import { Command } from "commander";
import * as fs from "fs";
import * as path from "path";
import { execFileSync, execSync, spawnSync } from "child_process";
import {
  getActiveSessionPath,
  getSession,
  listSessions,
  setSessionField,
  stopSession,
} from "@ist/sesh-session";
import { loadDetectorReplay, resolveDetectorEventsDir } from "./status/detectorEvents";
import { loadSmonLive, resolveSmonLiveDir } from "./status/smonLive";
import { loadMessengerEdges } from "./status/messengerEdges";
import { parseOnlyFilter, Verdict } from "./status/judge";
import { buildStatusReport, renderStatusText } from "./status/report";
import { getSessionStatePath } from "@ist/istate";
import { readRecordedManagerFile, RecordedManager } from "./state";
import {
  readAncestorPids,
  readTmuxNameFromRecord,
  classifyCaller,
  tmuxPanePidsDefault,
} from "./caller";
import {
  buildIstateManagerArgs,
  Message,
  ownerFromRecord,
  runCreate,
  stopWorkerTargets,
  runStart,
  StartDeps,
  StartResult,
} from "./start";

const program = new Command();

// Read version from package.json
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf-8"));

// ANSI color codes
const colors = {
  green: "\x1b[32m",
  gray: "\x1b[90m",
  reset: "\x1b[0m",
};

program
  .name("itda")
  .description("IST TDA CLI - Manage tda-manager/worker sessions")
  .version(pkg.version);

// itda start — real I/O wiring only; logic lives in start.ts / caller.ts
interface StartCmdOptions {
  workspace?: string;
  workerOf?: string;
  manager?: boolean;
  cli?: string;
}

function realStartDeps(): StartDeps {
  return {
    getSession: (n) => getSession(n),
    getRecordedManager: (n) => readRecordedManager(n),
    classifyCaller: () =>
      classifyCaller({
        env: process.env,
        tmuxCurrentSession: (pane) => {
          try {
            return execFileSync("tmux", ["display-message", "-p", "-t", pane, "#S"], {
              encoding: "utf-8",
              stdio: ["pipe", "pipe", "pipe"],
              timeout: 3000,
            }).trim() || undefined;
          } catch {
            return undefined;
          }
        },
        tmuxPanePids: tmuxPanePidsDefault,
        ancestorPids: () => readAncestorPids(),
        listSessions: () => listSessions(),
        getProfile: (n) => {
          const cfg = getSession(n);
          return cfg ? cfg.profile ?? "" : undefined;
        },
        getTmuxName: (n) => readTmuxNameFromRecord(getActiveSessionPath(n)),
      }),
    isRunning: (n) => getRunningTmuxSessions().has(n),
    spawnIsesh: (args) => spawnSync("isesh", args, { stdio: "inherit" }),
    setManager: (worker, manager) =>
      spawnSync("istate", buildIstateManagerArgs(worker, manager), { stdio: ["ignore", "ignore", "inherit"] }),
  };
}

function printMessage(m: Message): void {
  if (m.stream === "stderr") console.error(m.text);
  else console.log(m.text);
}

function exitWith(run: () => StartResult, label: string): void {
  let code: number;
  try {
    code = run().code;
  } catch (error) {
    console.error(`${label}:`, error instanceof Error ? error.message : error);
    code = 1;
  }
  if (code !== 0) process.exit(code);
}

program
  .command("start <name>")
  .description(
    "Create and launch a session. From a tda-manager: worker of that manager. " +
      "From an owner terminal: -w <path> creates a tda-manager."
  )
  .option("-w, --workspace <path>", "Workspace path (manager workspace, or worker repo; worker default = manager workspace)")
  .option("--worker-of <manager>", "Parent manager session (creates tda-worker; default: the calling tda-manager)")
  .option("--manager", "Create a tda-manager explicitly (required when called from inside a manager)")
  .option(
    "--cli <type>",
    "CLI type passed to `isesh start --cli` (claude, cursor, codex, gemini, copilot, agy). " +
      "On restart of an existing session this permanently changes its stored cli (isesh saves it to the config)"
  )
  .action((name: string, options: StartCmdOptions) => {
    exitWith(() => runStart(name, options, realStartDeps(), printMessage), "Failed to start session");
  });

// itda create (deprecated alias of `itda start`)
program
  .command("create <name>")
  .description("[deprecated] Alias of `itda start` (now also launches the session)")
  .option("-w, --workspace <path>", "Workspace path (creates tda-manager)")
  .option("--worker-of <parent>", "Parent manager session name (creates tda-worker)")
  .action((name: string, options: { workspace?: string; workerOf?: string }) => {
    exitWith(() => runCreate(name, options, realStartDeps(), printMessage), "Failed to create session");
  });

// itda list
program
  .command("list")
  .description("List tda-manager sessions")
  .option("-a, --all", "Show all sessions (including inactive)")
  .option("-i, --include <pattern>", "Filter sessions matching pattern (supports * ? wildcards)")
  .option("-e, --exclude <pattern>", "Exclude sessions matching pattern (supports * ? wildcards)")
  .action((options: FilterOptions) => {
    try {
      const allSessions = getSessionsByProfile("tda-manager");
      const filtered = filterSessions(allSessions, options);

      if (filtered.length === 0) {
        if (!options.all && allSessions.length > 0) {
          console.log("No active sessions found. Use --all to see all sessions.");
        } else {
          console.log("No tda-manager sessions found.");
        }
        return;
      }

      // Display sessions (one line each)
      for (const session of filtered) {
        const statusText = session.status === "running"
          ? `${colors.green}[active]${colors.reset}`
          : `${colors.gray}[inactive]${colors.reset}`;

        const workspacePart = session.workspace ? ` ${abbreviatePath(session.workspace)}` : "";

        console.log(`${session.name} ${statusText}${workspacePart}`);
      }
    } catch (error) {
      console.error("Failed to list sessions:", error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

// itda tree
program
  .command("tree")
  .description("Display manager-worker relationship tree")
  .option("-a, --all", "Show all sessions (including inactive)")
  .option("-i, --include <pattern>", "Filter sessions matching pattern (supports * ? wildcards)")
  .option("-e, --exclude <pattern>", "Exclude sessions matching pattern (supports * ? wildcards)")
  .option("--status", "Show per-node work state (detector/smon/messenger) and a verdict per manager subtree")
  .option("--json", "With --status: print the status report as JSON")
  .option("--stall-min <n>", "With --status: minutes before pending/unwatched waits count as STALLED", "10")
  .option("--quiet-min <n>", "With --status: minutes all-idle before a subtree is QUIESCENT", "30")
  .option("--only <verdicts>", "With --status: show only these verdicts (comma list, e.g. stalled,quiescent)")
  .action((options: TreeOptions) => {
    try {
      const allManagers = getSessionsByProfile("tda-manager");
      const allWorkers = getSessionsByProfile("tda-worker");

      // Apply name filters (include/exclude) to managers and workers
      const nameFilterOpts: FilterOptions = { all: true, include: options.include, exclude: options.exclude };
      const filteredManagers = filterSessions(allManagers, nameFilterOpts);
      const filteredWorkers = filterSessions(allWorkers, nameFilterOpts);

      // Build tree: for each manager, find its workers (istate `manager` first, name prefix fallback)
      const managerNames = allManagers.map((m) => m.name);
      const ownerByWorker = new Map(filteredWorkers.map((w) => [w.name, workerOwner(w.name, managerNames)]));
      const tree: Array<{ manager: SessionInfo; workers: SessionInfo[] }> = [];

      for (const manager of filteredManagers) {
        const managerWorkers = filteredWorkers.filter((w) => ownerByWorker.get(w.name) === manager.name);

        if (options.all) {
          // Show everything
          tree.push({ manager, workers: managerWorkers });
        } else {
          // Active-only mode: filter workers to active only
          const activeWorkers = managerWorkers.filter(isActive);

          if (isActive(manager) || activeWorkers.length > 0) {
            // Show manager if it's active OR has active workers
            tree.push({ manager, workers: activeWorkers });
          }
        }
      }

      if (options.status || options.json) {
        runTreeStatus(tree, allManagers, allWorkers, options);
        return;
      }

      if (tree.length === 0) {
        if (!options.all && allManagers.length > 0) {
          console.log("No active sessions found. Use --all to see all sessions.");
        } else {
          console.log("No tda-manager sessions found.");
        }
        return;
      }

      for (const { manager, workers } of tree) {
        const statusText = manager.status === "running"
          ? `${colors.green}[active]${colors.reset}`
          : `${colors.gray}[inactive]${colors.reset}`;
        console.log(`${manager.name} (manager) ${statusText}`);

        if (workers.length === 0) {
          console.log(`${colors.gray}└── (no workers)${colors.reset}`);
        } else {
          workers.forEach((worker, idx) => {
            const isLast = idx === workers.length - 1;
            const prefix = isLast ? "└──" : "├──";
            const workerStatus = worker.status === "running"
              ? `${colors.green}[active]${colors.reset}`
              : `${colors.gray}[inactive]${colors.reset}`;
            console.log(`${prefix} ${worker.name} (worker) ${workerStatus}`);
          });
        }
        console.log();
      }
    } catch (error) {
      console.error("Failed to display tree:", error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

// itda describe
program
  .command("describe <name> <description>")
  .description("Set description for a session")
  .action((name: string, description: string) => {
    try {
      const result = setSessionField(name, "description", description);
      if (!result.success) {
        console.error(`Error: ${result.error}`);
        process.exit(1);
      }
      console.log(`Description set for ${name}`);
    } catch (error) {
      console.error("Failed to set description:", error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

// itda stop
program
  .command("stop <manager>")
  .description("Stop a tda-manager session and its workers (cascade by default)")
  .option("--keep-workers", "Stop only the manager, keep its workers running")
  .option("--workers-only", "Stop only the workers, keep the manager running")
  .option("--dry-run", "Show what would be stopped without stopping anything")
  .action(
    async (
      manager: string,
      options: { keepWorkers?: boolean; workersOnly?: boolean; dryRun?: boolean }
    ) => {
      try {
        if (options.keepWorkers && options.workersOnly) {
          console.error("Error: Cannot use both --keep-workers and --workers-only");
          process.exit(1);
        }

        // Locate the manager session
        const managerSession = getSessionsByProfile("tda-manager").find(
          (m) => m.name === manager
        );
        if (!managerSession) {
          console.error(`Error: tda-manager session not found: ${manager}`);
          process.exit(1);
        }

        // Find workers belonging to this manager: istate `manager` first, name prefix
        // `<manager>-` as fallback. Unlike `tree`, a worker whose istate cannot be read is
        // skipped with a warning (never stopped on the strength of its name prefix).
        const managerNames = getSessionsByProfile("tda-manager").map((m) => m.name);
        const allWorkers = getSessionsByProfile("tda-worker");
        const targetNames = new Set(
          stopWorkerTargets(manager, allWorkers.map((w) => w.name), managerNames, readRecordedManager, (msg) =>
            console.error(msg)
          )
        );
        const workers = allWorkers.filter((w) => targetNames.has(w.name));

        // Build target list respecting options.
        // Order matters: workers first, manager last (sequential).
        const targets: SessionInfo[] = [];
        if (!options.keepWorkers) {
          targets.push(...workers);
        }
        if (!options.workersOnly) {
          targets.push(managerSession);
        }

        if (targets.length === 0) {
          console.log("Nothing to stop.");
          return;
        }

        const roleOf = (t: SessionInfo) =>
          t.profile === "tda-manager" ? "manager" : "worker";

        // Dry run: list targets only, never stop.
        if (options.dryRun) {
          console.log(`${colors.gray}[dry-run]${colors.reset} Would stop:`);
          for (const t of targets) {
            const statusText =
              t.status === "running"
                ? `${colors.green}[running]${colors.reset}`
                : `${colors.gray}[${t.status}]${colors.reset}`;
            console.log(`  ${t.name} (${roleOf(t)}) ${statusText}`);
          }
          return;
        }

        // Stop sequentially: workers first, manager last.
        let stopped = 0;
        let failed = 0;
        let skipped = 0;

        for (const t of targets) {
          const role = roleOf(t);

          // Not running -> skip with a warning, do not count as failure.
          if (t.status !== "running") {
            console.log(
              `${colors.gray}- ${t.name} (${role}) not running — skipped${colors.reset}`
            );
            skipped++;
            continue;
          }

          // stopSession returns 0 on success, non-zero on failure/not-running.
          const code = await stopSession(t.name);
          if (code === 0) {
            console.log(`${colors.green}✓ ${t.name} (${role}) stopped${colors.reset}`);
            stopped++;
          } else {
            console.error(`✗ ${t.name} (${role}) failed to stop`);
            failed++;
          }
        }

        // Summary report.
        console.log();
        const parts = [`${colors.green}${stopped} stopped${colors.reset}`, `${failed} failed`];
        if (skipped > 0) parts.push(`${colors.gray}${skipped} skipped${colors.reset}`);
        console.log(`Summary: ${parts.join(", ")}`);

        // Any hard failure -> exit 1.
        if (failed > 0) {
          process.exit(1);
        }
      } catch (error) {
        console.error(
          "Failed to stop sessions:",
          error instanceof Error ? error.message : error
        );
        process.exit(1);
      }
    }
  );

// Types
interface SessionInfo {
  name: string;
  profile?: string;
  workspace?: string;
  status: "running" | "stopped" | "archived";
  cli?: string;
}

interface FilterOptions {
  all?: boolean;
  include?: string;
  exclude?: string;
}

interface TreeOptions extends FilterOptions {
  status?: boolean;
  json?: boolean;
  stallMin?: string;
  quietMin?: string;
  only?: string;
}

function parseMinutes(v: string | undefined, flag: string, def: number): number {
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) {
    console.error(`Error: ${flag} must be a non-negative number of minutes`);
    process.exit(1);
  }
  return n;
}

/** `itda tree --status`: read-only join of detector events + smon live + messenger sends. */
function runTreeStatus(
  tree: Array<{ manager: SessionInfo; workers: SessionInfo[] }>,
  allManagers: SessionInfo[],
  allWorkers: SessionInfo[],
  options: TreeOptions
): void {
  const stallMin = parseMinutes(options.stallMin, "--stall-min", 10);
  const quietMin = parseMinutes(options.quietMin, "--quiet-min", 30);
  let only: Set<Verdict> | null;
  try {
    only = parseOnlyFilter(options.only);
  } catch (e) {
    console.error(`Error: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }

  const now = Date.now();
  const detectorDir = resolveDetectorEventsDir();
  const det = loadDetectorReplay(detectorDir);
  const smonDir = resolveSmonLiveDir();
  const smon = loadSmonLive(smonDir, now);
  const msg = loadMessengerEdges(now);

  // Every session that belongs to some tree, regardless of display filters.
  const known = new Set<string>(allManagers.map((m) => m.name));
  const managerNames = allManagers.map((m) => m.name);
  for (const w of allWorkers) {
    if (workerOwner(w.name, managerNames)) known.add(w.name);
  }

  const report = buildStatusReport(
    tree.map((t) => ({ manager: t.manager, workers: t.workers })),
    {
      detector: det.replay,
      detectorFiles: det.files,
      detectorDir,
      detectorError: det.error,
      smon,
      smonDir,
      edges: msg.edges,
      edgesOk: msg.ok,
    },
    { stallMs: stallMin * 60_000, quietMs: quietMin * 60_000 },
    now,
    known,
    getRunningTmuxSessions()
  );
  if (only) {
    report.trees = report.trees.filter((t) => only!.has(t.verdict));
    report.unassigned = [];
  }

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (report.trees.length === 0 && report.unassigned.length === 0) {
    console.log(only ? "No subtrees match --only filter." : "No sessions found. Use --all to see all sessions.");
    return;
  }
  console.log(renderStatusText(report, !process.stdout.isTTY));
}

// Filter functions

function isActive(session: SessionInfo): boolean {
  return session.status === "running";
}

/** Convert a glob-like pattern to a RegExp.
 *  - No wildcards (* ?) → substring (contains) match
 *  - With wildcards → full-string match where * = .*, ? = .
 *  Always case-insensitive.
 */
function globToMatcher(pattern: string): (name: string) => boolean {
  const hasWildcard = /[*?]/.test(pattern);

  if (!hasWildcard) {
    // Simple contains match (case-insensitive)
    const lower = pattern.toLowerCase();
    return (name: string) => name.toLowerCase().includes(lower);
  }

  // Escape regex special chars except * and ?
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  // Convert glob wildcards to regex
  const regexStr = "^" + escaped.replace(/\*/g, ".*").replace(/\?/g, ".") + "$";
  const re = new RegExp(regexStr, "i");
  return (name: string) => re.test(name);
}

function filterSessions(sessions: SessionInfo[], opts: FilterOptions): SessionInfo[] {
  let result = sessions;

  // Apply include filter
  if (opts.include) {
    const match = globToMatcher(opts.include);
    result = result.filter((s) => match(s.name));
  }

  // Apply exclude filter
  if (opts.exclude) {
    const match = globToMatcher(opts.exclude);
    result = result.filter((s) => !match(s.name));
  }

  // Filter active-only unless --all
  if (!opts.all) {
    result = result.filter(isActive);
  }

  return result;
}

// Helper functions

const warnedUnreadable = new Set<string>();

/**
 * Owner manager of a worker: istate `manager` (session scope) first, name prefix fallback.
 * Unreadable istate → one stderr warning per worker, then the prefix fallback.
 */
function workerOwner(workerName: string, managerNames: string[]): string | undefined {
  return ownerFromRecord(workerName, readRecordedManager(workerName), managerNames, (msg) => {
    if (warnedUnreadable.has(workerName)) return;
    warnedUnreadable.add(workerName);
    console.error(msg);
  });
}

/** istate `manager` (session scope) of a session, distinguishing "none" from "unreadable". */
function readRecordedManager(name: string): RecordedManager {
  return readRecordedManagerFile(getSessionStatePath(name));
}

/** Get all running tmux session names in one shot (avoids N forks) */
function getRunningTmuxSessions(): Set<string> {
  try {
    const output = execSync("tmux list-sessions -F '#{session_name}' 2>/dev/null", {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    const sessions = new Set<string>();
    for (const line of output.trim().split("\n")) {
      const name = line.trim();
      // IST sessions use ist--{name} convention
      if (name.startsWith("ist--")) {
        sessions.add(name.slice(5));
      }
    }
    return sessions;
  } catch {
    return new Set();
  }
}

function getSessionsByProfile(profile: string): SessionInfo[] {
  try {
    const allNames = listSessions();
    const runningSet = getRunningTmuxSessions();
    const sessions: SessionInfo[] = [];

    for (const name of allNames) {
      const cfg = getSession(name);
      if (!cfg || cfg.profile !== profile) continue;

      const running = !cfg.archived && runningSet.has(name);
      sessions.push({
        name,
        profile: cfg.profile,
        workspace: cfg.workspace,
        status: cfg.archived ? "archived" : running ? "running" : "stopped",
        cli: cfg.cli,
      });
    }

    // Sort: running first, then by name
    return sessions.sort((a, b) => {
      if (a.status !== b.status) {
        if (a.status === "running") return -1;
        if (b.status === "running") return 1;
      }
      return a.name.localeCompare(b.name);
    });
  } catch (error) {
    console.error("Warning: Failed to get sessions:", error instanceof Error ? error.message : error);
    return [];
  }
}

function abbreviatePath(fullPath: string): string {
  const home = process.env.HOME || "";
  if (home && fullPath.startsWith(home)) {
    return "~" + fullPath.slice(home.length);
  }
  // Further abbreviate long paths
  const parts = fullPath.split("/");
  if (parts.length > 4) {
    return `.../${parts.slice(-2).join("/")}`;
  }
  return fullPath;
}

program.parseAsync();
