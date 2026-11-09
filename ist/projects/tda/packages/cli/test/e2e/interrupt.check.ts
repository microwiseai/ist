/**
 * Interruption check for the e2e harness: `npm run test:e2e:interrupt`.
 *
 * For SIGINT and SIGKILL: run the e2e file directly (`node start.e2e.test.js`, so the signal
 * hits the test process itself), wait until this run has live isolated sessions AND
 * loggable-core raw-pipe files (`/tmp/ist-pipe-raw-ist--<prefix>-*`), kill it, then verify the
 * watchdog left nothing: root gone, no process under the root, no watchdog for it, 0 raw-pipe
 * files for the prefix, nothing with the prefix on the real tmux server or in the real ~/.ist.
 */

import { spawn, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { pipeRawFiles, sleepMs } from "./harness";

const ROOT_RE = /^\/tmp\/ie2e\.[A-Za-z0-9]{6}$/;
const E2E_FILE = path.join(__dirname, "start.e2e.test.js");

function roots(): string[] {
  return fs.readdirSync("/tmp").map((n) => path.join("/tmp", n)).filter((p) => ROOT_RE.test(p));
}

function psLines(): string[] {
  return (spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf-8" }).stdout ?? "").split("\n");
}

/** Watchdog processes whose IE2E_WATCH_ROOT is `root` (root is in their env, not argv). */
function watchdogsFor(root: string): number[] {
  const out: number[] = [];
  for (const l of psLines()) {
    if (!l.includes("IE2E_WATCH_ROOT")) continue;
    const pid = Number(l.trim().split(/\s+/)[0]);
    try {
      const env = fs.readFileSync(`/proc/${pid}/environ`, "utf-8").split("\0");
      if (env.includes(`IE2E_WATCH_ROOT=${root}`)) out.push(pid);
    } catch {
      /* exited */
    }
  }
  return out;
}

function realSideTraces(prefix: string): string[] {
  const found: string[] = [];
  const home = os.userInfo().homedir;
  for (const rel of [["logs"], ["sessions"], ["state", "sessions"]]) {
    const dir = path.join(home, ".ist", ...rel);
    if (fs.existsSync(dir) && fs.readdirSync(dir).some((d) => d.startsWith(prefix))) found.push(`~/.ist/${rel.join("/")}`);
  }
  const real = spawnSync("tmux", ["list-sessions", "-F", "#{session_name}"], { encoding: "utf-8" });
  if ((real.stdout ?? "").split("\n").some((s) => s.includes(prefix))) found.push("real tmux server");
  return found;
}

function check(signal: NodeJS.Signals): string[] {
  const before = new Set(roots());
  const child = spawn(process.execPath, [E2E_FILE], { stdio: "ignore", env: process.env });
  let root = "";
  let prefix = "";
  let pipes: string[] = [];
  let markers = 0;
  for (let i = 0; i < 1200; i++) {
    root = roots().find((r) => !before.has(r)) ?? "";
    if (root) {
      try {
        prefix = fs.readFileSync(path.join(root, "prefix"), "utf-8").trim();
        markers = fs.readdirSync(path.join(root, "markers")).length;
        pipes = prefix ? pipeRawFiles(prefix) : [];
      } catch {
        /* still being set up */
      }
      if (markers >= 3 && pipes.length >= 1) break;
    }
    sleepMs(100);
  }
  const problems: string[] = [];
  if (!root || markers < 3 || pipes.length < 1) {
    child.kill("SIGKILL");
    return [`${signal}: run never reached a killable state (root=${root} markers=${markers} pipes=${pipes.length})`];
  }
  console.log(`  ${signal}: killing pid ${child.pid} (root ${root}, prefix ${prefix}, ${markers} sessions launched, ${pipes.length} raw-pipe files)`);
  child.kill(signal);
  for (let i = 0; i < 200 && fs.existsSync(root); i++) sleepMs(100);
  sleepMs(1000);
  if (fs.existsSync(root)) problems.push(`${signal}: root ${root} still exists`);
  const stray = psLines().filter((l) => l.includes(root + "/"));
  if (stray.length) {
    problems.push(`${signal}: ${stray.length} processes under root: ${stray.map((l) => l.trim().slice(0, 120)).join(" | ")}`);
  }
  const wd = watchdogsFor(root);
  if (wd.length) problems.push(`${signal}: watchdog still running: ${wd.join(", ")}`);
  const leftPipes = pipeRawFiles(prefix);
  if (leftPipes.length) problems.push(`${signal}: raw-pipe files left: ${leftPipes.join(", ")}`);
  const real = realSideTraces(prefix);
  if (real.length) problems.push(`${signal}: real-side traces: ${real.join(", ")}`);
  if (!problems.length) console.log(`  ${signal}: ok — root, processes, watchdog, raw-pipe files (0) and real side all clean`);
  return problems;
}

const problems = [...check("SIGINT"), ...check("SIGKILL")];
if (problems.length) {
  console.error(`interrupt check FAILED:\n${problems.join("\n")}`);
  process.exit(1);
}
console.log("interrupt check: PASS");
