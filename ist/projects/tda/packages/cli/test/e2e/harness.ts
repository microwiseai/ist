/**
 * Isolated e2e harness for `itda start` (real isesh / istate / tmux, fake `claude`).
 *
 * Isolation (see architecture/todo/2026-10-26-itda-start.md "e2e", step 1 findings):
 * - sesh / istate / loggable / skit derive ~/.ist and ~/.chook from os.homedir() = $HOME,
 *   so every child runs with HOME=<root>/home.
 * - Exception (not HOME-based): loggable-core PipePaneProcessor hardcodes
 *   `/tmp/ist-pipe-raw-<tmux session>` (ignores HOME / TMPDIR / TMUX_TMPDIR). Those files are
 *   `/tmp/ist-pipe-raw-ist--<prefix>-…` for this run; the prefix (validated by PREFIX_RE) is
 *   written to <root>/prefix and cleanup, the watchdog and the stale sweep delete exactly the
 *   files with that prefix — nothing else in /tmp.
 * - sesh calls plain `tmux …` (no -L/-S), so the tmux server is chosen by TMUX_TMPDIR — but only
 *   when $TMUX / $TMUX_PANE are unset (an inherited $TMUX wins). The socket dir must be short
 *   (Unix socket path limit), hence <root> = mkdtemp("/tmp/ie2e.").
 * - The CLI isesh launches is the claude adapter's `claude`, resolved through PATH: a fake
 *   `claude` first in PATH writes a marker and `exec sleep`s. No real Claude is ever started;
 *   assertFakeCli() fails the test if one is.
 *
 * Every child process goes through run(), which calls assertIsolated() first: if the env does
 * not point at this harness's temp HOME / tmux dir (or $TMUX leaks in), nothing is executed.
 */

import { spawn, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/** Only directories matching this (created by mkdtemp below) are ever deleted. */
const ROOT_RE = /^\/tmp\/ie2e\.[A-Za-z0-9]{6}$/;
/** File in each root holding the owning harness pid. */
const OWNER_FILE = "owner.pid";
/** File in each root holding this run's session-name prefix. */
const PREFIX_FILE = "prefix";
/** Run prefix format: "e2e" + 5 base-36 chars (see constructor). */
const PREFIX_RE = /^e2e[0-9a-z]{5}$/;
/** loggable-core PipePaneProcessor's hardcoded raw-pipe file location. */
const PIPE_RAW_DIR = "/tmp";
const pipeRawPrefix = (prefix: string) => `ist-pipe-raw-ist--${prefix}-`;
/** A root without an owner file is only swept when this old (and no server/processes). */
const STALE_NO_OWNER_MS = 30 * 60_000;

/** Env keys never passed to children (they would tie a child to the real session/server/config). */
const STRIP_EXACT = [
  "TMUX", "TMUX_PANE", "ITDA_SESSION", "LOGSESSION_NAME", "UCL_SESSION_ID", "USAGE_COUNTER_DIR",
  "CLAUDE_CONFIG_DIR",
];
const STRIP_PREFIX = ["IST_", "CHOOK_"];
/** npm_config_* (and the rest of `npm run`'s npm_* vars) point at the real user config. */
const STRIP_RE = [/^npm_/i];
/** XDG base dirs are re-pointed under the temp HOME. */
const XDG = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const;
/** fake-claude wait (pane must show `sleep` + a marker). */
const FAKE_WAIT_MS = 30_000;

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class Harness {
  readonly root: string;
  readonly home: string;
  readonly tmuxDir: string;
  readonly binDir: string;
  readonly markerDir: string;
  readonly scriptDir: string;
  readonly wsDir: string;
  /** Unique per run; every session name starts with it. */
  readonly prefix: string;
  readonly env: Record<string, string>;
  /** Command prefix for itda: [ITDA_BIN] or [node, <cli>/dist/cli.js]. */
  readonly itdaCmd: string[];
  private readonly realHome = os.userInfo().homedir;
  private scriptSeq = 0;

  constructor() {
    this.itdaCmd = resolveItda();
    sweepStaleRoots();
    this.root = fs.mkdtempSync("/tmp/ie2e.");
    if (!ROOT_RE.test(this.root)) throw new Error(`unexpected harness root: ${this.root}`);
    // Owner pid: lets a later run tell a dead harness's root (sweepable) from a live one.
    fs.writeFileSync(path.join(this.root, OWNER_FILE), String(process.pid));
    this.prefix = `e2e${Date.now().toString(36).slice(-5)}`;
    if (!PREFIX_RE.test(this.prefix)) throw new Error(`unexpected run prefix: ${this.prefix}`);
    // Recorded so the watchdog / a later sweep can remove this run's /tmp/ist-pipe-raw-* files.
    fs.writeFileSync(path.join(this.root, PREFIX_FILE), this.prefix);
    startWatchdog(this.root);
    this.home = path.join(this.root, "home");
    this.tmuxDir = path.join(this.root, "tmux");
    this.binDir = path.join(this.root, "bin");
    this.markerDir = path.join(this.root, "markers");
    this.scriptDir = path.join(this.root, "scripts");
    this.wsDir = path.join(this.root, "ws");
    for (const d of [this.home, this.tmuxDir, this.binDir, this.markerDir, this.scriptDir, this.wsDir]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    }
    // usage-counter shims append to $HOME/.ist/usage/pending.spool; give them the dir.
    fs.mkdirSync(path.join(this.home, ".ist", "usage"), { recursive: true });

    // Fake `claude`: marker named after its own tmux session (#S of $TMUX_PANE), then sleep.
    const fake = path.join(this.binDir, "claude");
    fs.writeFileSync(
      fake,
      [
        "#!/bin/sh",
        "# itda e2e fake claude — never a real CLI",
        `S=$(tmux display-message -p -t "$TMUX_PANE" '#S' 2>/dev/null || echo unknown)`,
        `echo "$*" > "${this.markerDir}/$S.$$"`,
        "exec sleep 3600",
        "",
      ].join("\n"),
      { mode: 0o755 }
    );

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (STRIP_EXACT.includes(k) || STRIP_PREFIX.some((p) => k.startsWith(p))) continue;
      if (STRIP_RE.some((re) => re.test(k))) continue;
      env[k] = v;
    }
    env.HOME = this.home;
    env.TMUX_TMPDIR = this.tmuxDir;
    env.XDG_CONFIG_HOME = path.join(this.home, ".config");
    env.XDG_DATA_HOME = path.join(this.home, ".local", "share");
    env.XDG_STATE_HOME = path.join(this.home, ".local", "state");
    env.XDG_CACHE_HOME = path.join(this.home, ".cache");
    for (const k of XDG) fs.mkdirSync(env[k], { recursive: true });
    // `npm run` prepends every ancestor node_modules/.bin (e.g. a stale ~/node_modules/.bin/skit,
    // the package's own istate): drop them so children use the installed tools.
    const inherited = (process.env.PATH ?? "").split(":").filter((p) => p && !/node_modules\/\.bin\/?$/.test(p));
    env.PATH = [this.binDir, ...inherited].join(":");
    this.env = env;
    this.assertIsolated(this.env);
  }

  /** Guard: refuse to run anything unless the env is fully isolated to this harness. */
  assertIsolated(env: Record<string, string | undefined>): void {
    const problems: string[] = [];
    if (!ROOT_RE.test(this.root)) problems.push(`root ${this.root} is not a harness dir`);
    if (env.HOME !== this.home) problems.push(`HOME=${env.HOME} (expected ${this.home})`);
    if (!env.HOME || env.HOME === this.realHome || !env.HOME.startsWith(this.root + "/")) {
      problems.push(`HOME is not under the harness root`);
    }
    if (env.TMUX !== undefined) problems.push("TMUX is set");
    if (env.TMUX_PANE !== undefined) problems.push("TMUX_PANE is set");
    if (env.TMUX_TMPDIR !== this.tmuxDir) problems.push(`TMUX_TMPDIR=${env.TMUX_TMPDIR}`);
    if (!env.PATH?.startsWith(this.binDir + ":")) problems.push("fake claude is not first in PATH");
    if (env.PATH?.split(":").some((p) => /node_modules\/\.bin\/?$/.test(p))) {
      problems.push("PATH contains node_modules/.bin (tools could be shadowed)");
    }
    const npmKeys = Object.keys(env).filter((k) => /^npm_config_/i.test(k));
    if (npmKeys.length) problems.push(`npm_config_* set (${npmKeys.join(", ")})`);
    for (const k of XDG) {
      if (!env[k] || !env[k]!.startsWith(this.home + "/")) problems.push(`${k}=${env[k]} is not under the temp HOME`);
    }
    if (env.CLAUDE_CONFIG_DIR !== undefined) problems.push("CLAUDE_CONFIG_DIR is set");
    if (problems.length) throw new Error(`e2e isolation guard: refusing to run (${problems.join("; ")})`);
  }

  /** Run a command with the isolated env (guarded). */
  run(cmd: string, args: string[], opts: { timeoutMs?: number } = {}): RunResult {
    this.assertIsolated(this.env);
    const r = spawnSync(cmd, args, {
      env: this.env,
      cwd: this.root,
      encoding: "utf-8",
      timeout: opts.timeoutMs ?? 120_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (r.error) throw new Error(`${cmd} ${args.join(" ")}: ${r.error.message}`);
    return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  }

  itda(...args: string[]): RunResult {
    return this.run(this.itdaCmd[0], [...this.itdaCmd.slice(1), ...args]);
  }
  isesh(...args: string[]): RunResult {
    return this.run("isesh", args);
  }
  istate(...args: string[]): RunResult {
    return this.run("istate", args);
  }
  tmux(...args: string[]): RunResult {
    return this.run("tmux", args, { timeoutMs: 10_000 });
  }

  /** Session name for a role suffix. */
  name(suffix: string): string {
    return `${this.prefix}-${suffix}`;
  }

  ws(name: string): string {
    const d = path.join(this.wsDir, name);
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  /** tmux session name sesh uses for `name` (read from the active record, never derived). */
  tmuxNameOf(name: string): string {
    const rec = JSON.parse(fs.readFileSync(path.join(this.home, ".ist", "sessions", `${name}.json`), "utf-8"));
    return rec.tmux_session as string;
  }

  config(name: string): { profile?: string; workspace?: string; cli?: string } | null {
    const r = this.isesh("show", name);
    if (r.code !== 0) return null;
    const m = r.stdout.match(/\{[\s\S]*\}/);
    return m ? JSON.parse(m[0]) : null;
  }

  recordedManager(name: string): string | undefined {
    const r = this.istate("get", "manager", "--session", name);
    const v = r.stdout.trim();
    return r.code === 0 && v && v !== "(undefined)" ? v : undefined;
  }

  sessionEnv(name: string, key: string): string | undefined {
    const r = this.tmux("show-environment", "-t", this.tmuxNameOf(name), key);
    if (r.code !== 0) return undefined;
    const line = r.stdout.trim();
    return line.startsWith(`${key}=`) ? line.slice(key.length + 1) : undefined;
  }

  isRunning(name: string): boolean {
    let t: string;
    try {
      t = this.tmuxNameOf(name);
    } catch {
      return false;
    }
    return this.tmux("has-session", "-t", `=${t}`).code === 0;
  }

  /** Number of fake-claude launches recorded for a session. */
  launches(name: string): number {
    let t: string;
    try {
      t = this.tmuxNameOf(name);
    } catch {
      return 0;
    }
    return fs.readdirSync(this.markerDir).filter((f) => f.startsWith(`${t}.`)).length;
  }

  /**
   * The session's pane runs the fake: its marker exists and the pane command is `sleep`
   * (a real claude would show `claude`/`node`). Waits briefly for the fake to exec.
   */
  assertFakeCli(name: string, expectedLaunches?: number, waitMs = FAKE_WAIT_MS): void {
    const t = this.tmuxNameOf(name);
    let cmd = "";
    for (let i = 0; i < waitMs / 100; i++) {
      cmd = this.tmux("list-panes", "-t", `=${t}`, "-F", "#{pane_current_command}").stdout.trim().split("\n")[0];
      if (cmd === "sleep" && this.launches(name) > 0) break;
      sleepMs(100);
    }
    if (cmd !== "sleep") throw new Error(`session ${name}: pane runs '${cmd}', not the fake claude (sleep)`);
    const n = this.launches(name);
    if (n === 0) throw new Error(`session ${name}: no fake-claude marker`);
    if (expectedLaunches !== undefined && n !== expectedLaunches) {
      throw new Error(`session ${name}: ${n} fake-claude launches, expected ${expectedLaunches}`);
    }
  }

  /**
   * Run `itda <args>` inside a new window of `session` (real tmux pane: $TMUX, $TMUX_PANE and the
   * session env such as ITDA_SESSION are inherited from tmux). `unset` removes env vars first, to
   * force the tmux #S path (ITDA_SESSION) or the ancestry path (ITDA_SESSION + TMUX_PANE).
   */
  itdaInPane(session: string, args: string[], unset: string[] = []): RunResult {
    this.assertIsolated(this.env);
    const id = ++this.scriptSeq;
    const out = path.join(this.scriptDir, `${id}.out`);
    const err = path.join(this.scriptDir, `${id}.err`);
    const rc = path.join(this.scriptDir, `${id}.rc`);
    const script = path.join(this.scriptDir, `${id}.sh`);
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    fs.writeFileSync(
      script,
      [
        "#!/bin/sh",
        ...unset.map((k) => `unset ${k}`),
        `${[...this.itdaCmd, ...args].map(q).join(" ")} > ${q(out)} 2> ${q(err)}`,
        `echo $? > ${q(rc)}.tmp && mv ${q(rc)}.tmp ${q(rc)}`,
        "",
      ].join("\n"),
      { mode: 0o755 }
    );
    const w = this.tmux("new-window", "-d", "-t", `=${this.tmuxNameOf(session)}:`, `sh ${script}`);
    if (w.code !== 0) throw new Error(`new-window in ${session} failed: ${w.stderr}`);
    for (let i = 0; i < 1200 && !fs.existsSync(rc); i++) sleepMs(100);
    if (!fs.existsSync(rc)) throw new Error(`itda in pane of ${session} did not finish`);
    return {
      code: Number(fs.readFileSync(rc, "utf-8").trim()),
      stdout: fs.readFileSync(out, "utf-8"),
      stderr: fs.readFileSync(err, "utf-8"),
    };
  }

  /**
   * Put the kit's profiles into the temp HOME.
   * - ITDA_E2E_PROFILES_DIR=<dir>: copy tda-manager.md / tda-worker.md from there (Docker: the
   *   profiles the real `skit install @ist/tda-kit@<v>` put into the container's ~/.ist/profiles).
   * - else `skit install <ITDA_E2E_KIT | ../tda-kit> --deps none` (no global deps).
   */
  installKitProfiles(): void {
    const fromDir = process.env.ITDA_E2E_PROFILES_DIR;
    if (fromDir) {
      const dest = path.join(this.home, ".ist", "profiles");
      fs.mkdirSync(dest, { recursive: true });
      for (const p of ["tda-manager", "tda-worker"]) {
        fs.copyFileSync(path.join(fromDir, `${p}.md`), path.join(dest, `${p}.md`));
      }
      return;
    }
    const spec = process.env.ITDA_E2E_KIT ?? path.resolve(__dirname, "..", "..", "..", "..", "tda-kit");
    // `--deps none`: never install global npm deps from inside the harness.
    const r = this.run("skit", ["install", spec, "--deps", "none", "-y"], { timeoutMs: 180_000 });
    if (r.code !== 0) throw new Error(`skit install ${spec} failed: ${r.stderr || r.stdout}`);
    for (const p of ["tda-manager", "tda-worker"]) {
      if (!fs.existsSync(path.join(this.home, ".ist", "profiles", `${p}.md`))) {
        throw new Error(`profile ${p} not installed into the temp HOME`);
      }
    }
  }

  /** Sesh sessions known in the temp HOME. */
  listSessions(): string[] {
    const r = this.isesh("list", "-a", "--json");
    if (r.code !== 0) return [];
    try {
      const data = JSON.parse(r.stdout);
      const arr: unknown[] = Array.isArray(data) ? data : data.sessions ?? [];
      return arr.map((s) => (typeof s === "string" ? s : (s as { name: string }).name));
    } catch {
      return [];
    }
  }

  /** Processes whose command line references the harness root (fake sleeps, pipe-pane processors…). */
  strayProcesses(): string[] {
    const r = spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf-8" });
    return (r.stdout ?? "")
      .split("\n")
      .filter((l) => l.includes(this.root) && !l.includes("ps -eo"))
      .map((l) => l.trim());
  }

  /**
   * Cleanup (always): kill + `isesh delete --all` every session, verify none left, kill the
   * isolated tmux server, verify no stray processes, then remove the harness root (only that
   * exact mkdtemp path). Returns problems instead of throwing so every step still runs.
   */
  private cleaned = false;

  cleanup(): string[] {
    if (this.cleaned) return [];
    this.cleaned = true;
    const problems: string[] = [];
    const safe = (label: string, f: () => void) => {
      try {
        f();
      } catch (e) {
        problems.push(`${label}: ${e instanceof Error ? e.message : e}`);
      }
    };
    // Only this run's sessions (prefix). `isesh list -a` also reports non-session log dirs such
    // as istate's `istate-events`; those go away with the root below.
    const ours = () => this.listSessions().filter((s) => s.startsWith(`${this.prefix}-`));
    safe("sessions", () => {
      for (const s of ours()) {
        if (this.isRunning(s)) this.isesh("kill", s);
        const d = this.isesh("delete", s, "--all");
        if (d.code !== 0) problems.push(`isesh delete ${s} --all: ${d.stderr.trim() || d.stdout.trim()}`);
      }
      const left = ours();
      if (left.length) problems.push(`sessions left after delete: ${left.join(", ")}`);
    });
    safe("tmux", () => {
      this.tmux("kill-server");
    });
    safe("processes", () => {
      for (let i = 0; i < 30 && this.strayProcesses().length; i++) sleepMs(200);
      const stray = this.strayProcesses();
      if (stray.length) {
        problems.push(`stray processes: ${stray.join(" | ")}`);
        for (const l of stray) {
          const pid = Number(l.split(/\s+/)[0]);
          if (pid > 1) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              /* already gone */
            }
          }
        }
      }
    });
    safe("pipe-raw", () => {
      // isesh normally removes these; anything left (e.g. after a failed step) goes here.
      removePipeRawFiles(this.prefix);
      const left = pipeRawFiles(this.prefix);
      if (left.length) problems.push(`pipe-raw files left: ${left.join(", ")}`);
    });
    safe("root", () => {
      if (!ROOT_RE.test(this.root)) throw new Error(`refusing to delete ${this.root}`);
      fs.rmSync(this.root, { recursive: true, force: true });
      if (fs.existsSync(this.root)) problems.push(`${this.root} still exists`);
    });
    safe("real side", () => {
      // Read-only check that nothing leaked into the real HOME / default tmux server.
      for (const rel of [["logs"], ["sessions"], ["state", "sessions"]]) {
        const dir = path.join(this.realHome, ".ist", ...rel);
        if (fs.existsSync(dir) && fs.readdirSync(dir).some((d) => d.startsWith(this.prefix))) {
          problems.push(`real ~/.ist/${rel.join("/")} has ${this.prefix}* entries`);
        }
      }
      const real = spawnSync("tmux", ["list-sessions", "-F", "#{session_name}"], {
        encoding: "utf-8",
        env: { ...process.env },
      });
      if ((real.stdout ?? "").split("\n").some((s) => s.includes(this.prefix))) {
        problems.push(`real tmux server has ${this.prefix}* sessions`);
      }
    });
    return problems;
  }
}

/**
 * Detached watchdog: when this test process is gone for ANY reason (SIGINT / SIGTERM / SIGKILL /
 * crash), kill the isolated tmux server and every process under the root, then delete the root.
 *
 * Why not process.on('SIGINT'): the e2e is fully synchronous (spawnSync, blocking waits), so a JS
 * signal handler only runs when the event loop next turns — i.e. not during the run — and while
 * registered it also suppresses the default "terminate" action. The watchdog runs regardless.
 * The root is passed via env (not argv) so the stray-process check never matches the watchdog.
 * After a normal cleanup the root is gone and the watchdog exits by itself.
 */
function startWatchdog(root: string): void {
  const code = `
    const fs = require("fs"), path = require("path"), os = require("os"), cp = require("child_process");
    const root = process.env.IE2E_WATCH_ROOT, owner = Number(process.env.IE2E_WATCH_OWNER);
    if (!/^\\/tmp\\/ie2e\\.[A-Za-z0-9]{6}$/.test(root || "")) process.exit(0);
    // A killed owner can linger as a zombie until its parent reaps it; kill(p, 0) still succeeds
    // on a zombie, so check the /proc state too.
    const zombie = (p) => { try { const s = fs.readFileSync("/proc/" + p + "/stat", "utf-8"); return s.slice(s.lastIndexOf(")") + 2, s.lastIndexOf(")") + 3) === "Z"; } catch { return false; } };
    const alive = (p) => { try { process.kill(p, 0); } catch (e) { return e.code === "EPERM"; } return !zombie(p); };
    const timer = setInterval(() => {
      if (!fs.existsSync(root)) { clearInterval(timer); return; }
      if (alive(owner)) return;
      clearInterval(timer);
      const env = { ...process.env }; delete env.TMUX; delete env.TMUX_PANE;
      const sock = path.join(root, "tmux", "tmux-" + os.userInfo().uid, "default");
      try { cp.spawnSync("tmux", ["-S", sock, "kill-server"], { env, stdio: "ignore", timeout: 5000 }); } catch {}
      const ps = cp.spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf-8" }).stdout || "";
      for (const l of ps.split("\\n")) {
        if (!l.includes(root + "/")) continue;
        const pid = Number(l.trim().split(/\\s+/)[0]);
        if (pid > 1 && pid !== process.pid) { try { process.kill(pid, "SIGKILL"); } catch {} }
      }
      // loggable-core's hardcoded /tmp/ist-pipe-raw-ist--<prefix>-* (exact prefix, validated).
      let prefix = "";
      try { prefix = fs.readFileSync(path.join(root, "prefix"), "utf-8").trim(); } catch {}
      if (/^e2e[0-9a-z]{5}$/.test(prefix)) {
        const head = "ist-pipe-raw-ist--" + prefix + "-";
        for (const n of fs.readdirSync("/tmp")) {
          if (!n.startsWith(head)) continue;
          const f = path.join("/tmp", n);
          try { if (fs.lstatSync(f).isFile()) fs.rmSync(f, { force: true }); } catch {}
        }
      }
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }, 500);
  `;
  const env: NodeJS.ProcessEnv = { ...process.env, IE2E_WATCH_ROOT: root, IE2E_WATCH_OWNER: String(process.pid) };
  delete env.TMUX;
  delete env.TMUX_PANE;
  const child = spawn(process.execPath, ["-e", code], { env, detached: true, stdio: "ignore" });
  child.unref();
}

/**
 * Remove roots left by harness runs that died without cleanup (SIGKILL, crash). Only paths
 * matching ROOT_RE are considered, and only when their owner pid is gone (or, for roots
 * without an owner file, when older than STALE_NO_OWNER_MS with no live tmux server and no
 * process referencing them). Their isolated tmux server and processes are killed first.
 */
export function sweepStaleRoots(): string[] {
  const swept: string[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync("/tmp");
  } catch {
    return swept;
  }
  for (const e of entries) {
    const root = path.join("/tmp", e);
    if (!ROOT_RE.test(root)) continue;
    try {
      if (!fs.statSync(root).isDirectory()) continue;
      const owner = readOwner(root);
      const refs = processesReferencing(root);
      const sock = path.join(root, "tmux", `tmux-${os.userInfo().uid}`, "default");
      const env = { ...process.env };
      delete env.TMUX;
      delete env.TMUX_PANE;
      const serverUp = fs.existsSync(sock) &&
        spawnSync("tmux", ["-S", sock, "list-sessions"], { env, stdio: "ignore", timeout: 5000 }).status === 0;
      let stale: boolean;
      if (owner !== undefined) {
        stale = !pidAlive(owner);
      } else {
        stale = Date.now() - fs.statSync(root).mtimeMs > STALE_NO_OWNER_MS && !serverUp && refs.length === 0;
      }
      if (!stale) continue;
      if (serverUp) spawnSync("tmux", ["-S", sock, "kill-server"], { env, stdio: "ignore", timeout: 5000 });
      for (const pid of processesReferencing(root)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* gone */
        }
      }
      const prefix = readPrefix(root);
      if (prefix) removePipeRawFiles(prefix);
      fs.rmSync(root, { recursive: true, force: true });
      swept.push(root);
    } catch {
      /* leave it for the next run */
    }
  }
  return swept;
}

/** This run's PipePaneProcessor raw files in /tmp (exact `ist-pipe-raw-ist--<prefix>-` match). */
export function pipeRawFiles(prefix: string): string[] {
  if (!PREFIX_RE.test(prefix)) throw new Error(`refusing pipe-raw lookup for bad prefix '${prefix}'`);
  const head = pipeRawPrefix(prefix);
  let names: string[];
  try {
    names = fs.readdirSync(PIPE_RAW_DIR);
  } catch {
    return [];
  }
  return names.filter((n) => n.startsWith(head)).map((n) => path.join(PIPE_RAW_DIR, n));
}

/** Delete this run's raw-pipe files (regular files only); returns what was removed. */
export function removePipeRawFiles(prefix: string): string[] {
  const removed: string[] = [];
  for (const f of pipeRawFiles(prefix)) {
    try {
      if (fs.lstatSync(f).isFile()) {
        fs.rmSync(f, { force: true });
        removed.push(f);
      }
    } catch {
      /* gone already */
    }
  }
  return removed;
}

function readPrefix(root: string): string | undefined {
  try {
    const p = fs.readFileSync(path.join(root, PREFIX_FILE), "utf-8").trim();
    return PREFIX_RE.test(p) ? p : undefined;
  } catch {
    return undefined;
  }
}

function readOwner(root: string): number | undefined {
  try {
    const n = Number(fs.readFileSync(path.join(root, OWNER_FILE), "utf-8").trim());
    return Number.isInteger(n) && n > 1 ? n : undefined;
  } catch {
    return undefined;
  }
}

/** Alive = signalable and not a zombie (a killed owner stays a zombie until reaped). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
    return s.slice(s.lastIndexOf(")") + 2, s.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return true;
  }
}

function processesReferencing(root: string): number[] {
  const r = spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf-8" });
  return (r.stdout ?? "")
    .split("\n")
    .filter((l) => l.includes(root + "/") || l.endsWith(root))
    .map((l) => Number(l.trim().split(/\s+/)[0]))
    .filter((p) => p > 1 && p !== process.pid);
}

function resolveItda(): string[] {
  if (process.env.ITDA_BIN) return [process.env.ITDA_BIN];
  const cli = path.resolve(__dirname, "..", "..", "..", "dist", "cli.js");
  if (!fs.existsSync(cli)) throw new Error(`local dist not built: ${cli} (run npm run build, or set ITDA_BIN)`);
  return [process.execPath, cli];
}

export function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
