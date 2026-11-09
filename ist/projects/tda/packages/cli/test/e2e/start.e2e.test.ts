/**
 * e2e: `itda start` scenarios against real isesh / istate / tmux in an isolated HOME + tmux
 * server, with a fake `claude`. Run with `npm run test:e2e` (not part of `npm test`).
 * Target: local dist by default; ITDA_BIN=<installed itda> to test an installed build.
 *
 * Tests run in order and share state (one manager tree built up step by step).
 */

import { after, before, describe, test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import { Harness, pipeRawFiles } from "./harness";

let h: Harness;

const ok = (r: { code: number; stdout: string; stderr: string }, what: string) =>
  assert.equal(r.code, 0, `${what} failed (code ${r.code})\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
const fails = (r: { code: number; stdout: string; stderr: string }, re: RegExp, what: string) => {
  assert.notEqual(r.code, 0, `${what} unexpectedly succeeded\nstdout: ${r.stdout}`);
  assert.match(r.stderr + r.stdout, re, `${what}: unexpected message\nstderr: ${r.stderr}`);
};

// Ctrl-C / SIGTERM / SIGKILL: the harness's detached watchdog cleans up (see startWatchdog);
// no JS signal handlers here — they cannot run during the synchronous steps and would block
// the default termination.

describe("itda start e2e (isolated)", { concurrency: 1 }, () => {
  let M: string, W1: string, W2: string, W3: string, W4: string, W5: string;
  let M2: string, M3: string, LEG: string, LEGW: string;
  /** F-4: EXT = istate-owned by M with an unrelated name; MX = `<M>-x` recorded under M2. */
  let EXT: string, MX: string;
  let wsM: string, wsR1: string, wsR2: string;

  before(() => {
    h = new Harness();
    h.installKitProfiles();
    EXT = h.name("ext");
    MX = h.name("m-x");
    M = h.name("m");
    W1 = h.name("m-w1");
    W2 = h.name("m-w2");
    W3 = h.name("m-w3");
    W4 = h.name("m-w4");
    W5 = h.name("m-w5");
    M2 = h.name("m2");
    M3 = h.name("m3");
    LEG = h.name("leg");
    LEGW = h.name("leg-w1");
    wsM = h.ws("mgr");
    wsR1 = h.ws("r1");
    wsR2 = h.ws("r2");
  });

  after(() => {
    if (!h) return;
    const problems = h.cleanup();
    assert.deepEqual(problems, [], `cleanup problems:\n${problems.join("\n")}`);
  });

  test("guard: harness env is isolated (temp HOME, TMUX unset, own tmux dir, fake claude first)", () => {
    assert.doesNotThrow(() => h.assertIsolated(h.env));
    assert.throws(() => h.assertIsolated({ ...h.env, TMUX: "/tmp/tmux-1000/default,1,0" }), /TMUX is set/);
    assert.throws(() => h.assertIsolated({ ...h.env, HOME: process.env.HOME }), /refusing to run/);
    assert.throws(() => h.assertIsolated({ ...h.env, npm_config_userconfig: "/x/.npmrc" }), /npm_config_\* set/);
    assert.throws(() => h.assertIsolated({ ...h.env, XDG_CONFIG_HOME: "/x/.config" }), /XDG_CONFIG_HOME=.*not under the temp HOME/);
    assert.throws(() => h.assertIsolated({ ...h.env, CLAUDE_CONFIG_DIR: "/x/.claude" }), /CLAUDE_CONFIG_DIR is set/);
    for (const k of Object.keys(h.env)) assert.doesNotMatch(k, /^npm_/i);
    // pipe-raw cleanup is scoped to a validated run prefix only
    assert.match(h.prefix, /^e2e[0-9a-z]{5}$/);
    for (const bad of ["", "e2e", "e2e*", "e2eabc", "x2eabcde", "e2eabcde-", "../e2eabcde"]) {
      assert.throws(() => pipeRawFiles(bad), /bad prefix/, bad);
    }
  });

  test("guard: assertFakeCli rejects a pane that is not the fake claude", () => {
    // A non-fake process in the isolated server, registered like a sesh session would be.
    const name = h.name("notfake");
    const tmuxName = `probe-${name}`;
    ok(h.tmux("new-session", "-d", "-s", tmuxName, "exec tail -f /dev/null"), "probe session");
    const recDir = path.join(h.home, ".ist", "sessions");
    fs.mkdirSync(recDir, { recursive: true });
    const rec = path.join(recDir, `${name}.json`);
    fs.writeFileSync(rec, JSON.stringify({ tmux_session: tmuxName }));
    try {
      assert.throws(() => h.assertFakeCli(name, undefined, 2000), /not the fake claude/);
    } finally {
      h.tmux("kill-session", "-t", `=${tmuxName}`);
      fs.rmSync(rec, { force: true });
    }
  });

  test("owner terminal: -w only → manager, ITDA_SESSION injected, fake claude used", () => {
    ok(h.itda("start", M, "-w", wsM), "itda start manager");
    assert.equal(h.config(M)?.profile, "tda-manager");
    assert.equal(h.config(M)?.workspace, wsM);
    assert.equal(h.sessionEnv(M, "ITDA_SESSION"), M);
    h.assertFakeCli(M, 1);
  });

  test("worker via --worker-of (-w = its repo): istate manager recorded", () => {
    ok(h.itda("start", W1, "--worker-of", M, "-w", wsR1), "itda start --worker-of");
    assert.equal(h.config(W1)?.profile, "tda-worker");
    assert.equal(h.config(W1)?.workspace, wsR1);
    assert.equal(h.recordedManager(W1), M);
    assert.equal(h.sessionEnv(W1, "ITDA_SESSION"), W1);
    h.assertFakeCli(W1, 1);
  });

  test("inside the manager: -w only → worker of the caller (ITDA_SESSION path)", () => {
    const r = h.itdaInPane(M, ["start", W2, "-w", wsR2]);
    ok(r, "itda start -w in manager pane");
    assert.match(r.stdout, /worker of .*, from caller/);
    assert.equal(h.config(W2)?.profile, "tda-worker");
    assert.equal(h.config(W2)?.workspace, wsR2);
    assert.equal(h.recordedManager(W2), M);
    h.assertFakeCli(W2, 1);
  });

  test("inside the manager: no flags → worker, manager workspace inherited", () => {
    ok(h.itdaInPane(M, ["start", W3]), "itda start (no flags) in manager pane");
    assert.equal(h.config(W3)?.workspace, wsM);
    assert.equal(h.recordedManager(W3), M);
    h.assertFakeCli(W3, 1);
  });

  test("inside the manager without ITDA_SESSION: tmux #S path ($TMUX_PANE) finds the manager", () => {
    ok(h.itdaInPane(M, ["start", W4], ["ITDA_SESSION"]), "itda start via #S");
    assert.equal(h.recordedManager(W4), M);
    h.assertFakeCli(W4, 1);
  });

  test("inside the manager without ITDA_SESSION and TMUX_PANE: ancestry path finds the manager", () => {
    ok(h.itdaInPane(M, ["start", W5], ["ITDA_SESSION", "TMUX_PANE"]), "itda start via ancestry");
    assert.equal(h.recordedManager(W5), M);
    h.assertFakeCli(W5, 1);
  });

  test("inside a non-manager session: -w only → error, nothing created", () => {
    const x = h.name("x");
    fails(h.itdaInPane(W1, ["start", x, "-w", wsR1]), /Cannot determine the calling manager.*not tda-manager/, "start in worker pane");
    assert.equal(h.config(x), null);
  });

  test("--manager inside a manager → manager; --manager + --worker-of → error", () => {
    ok(h.itdaInPane(M, ["start", M2, "--manager", "-w", h.ws("m2")]), "--manager in manager pane");
    assert.equal(h.config(M2)?.profile, "tda-manager");
    assert.equal(h.recordedManager(M2), undefined);
    h.assertFakeCli(M2, 1);
    fails(h.itda("start", h.name("y"), "--manager", "--worker-of", M, "-w", wsM), /both --manager and --worker-of/, "conflict");
  });

  test("create alias: warning, -w = manager even inside a manager; both / neither → error", () => {
    const r = h.itdaInPane(M, ["create", M3, "-w", h.ws("m3")]);
    ok(r, "create -w in manager pane");
    assert.match(r.stderr, /`itda create` is deprecated/);
    assert.equal(h.config(M3)?.profile, "tda-manager");
    h.assertFakeCli(M3, 1);
    fails(h.itda("create", h.name("z")), /Must specify either -w <path> or --worker-of/, "create (neither)");
    fails(h.itda("create", h.name("z"), "-w", wsM, "--worker-of", M), /Cannot use both -w and --worker-of/, "create (both)");
  });

  test("restart: running → error; -w mismatch → error; other manager → error", () => {
    fails(h.itda("start", W1, "--worker-of", M), /Session already running/, "start running");
    ok(h.isesh("kill", W1), "isesh kill worker");
    assert.equal(h.isRunning(W1), false);
    fails(h.itda("start", W1, "--worker-of", M, "-w", wsR2), /already exists with workspace/, "restart -w mismatch");
    fails(h.itda("start", W1, "--worker-of", M2), /recorded as a worker of/, "restart other manager");
    assert.equal(h.isRunning(W1), false);
    assert.equal(h.config(W1)?.workspace, wsR1);
    assert.equal(h.recordedManager(W1), M);
  });

  test("restart: workspace and manager preserved, env re-injected, relaunched once", () => {
    const r = h.itda("start", W1, "--worker-of", M);
    ok(r, "restart worker");
    assert.match(r.stdout, /Restarting/);
    assert.match(r.stdout, /Manager unchanged/);
    assert.equal(h.config(W1)?.workspace, wsR1); // not the manager's workspace
    assert.equal(h.recordedManager(W1), M);
    assert.equal(h.sessionEnv(W1, "ITDA_SESSION"), W1);
    h.assertFakeCli(W1, 2);
  });

  test("F-4 setup: istate ownership that the name prefix gets wrong (both directions)", () => {
    // (a) unrelated name, recorded under M → only istate says M
    ok(h.itda("start", EXT, "--worker-of", M, "-w", h.ws("ext")), "start ext --worker-of M");
    assert.equal(h.recordedManager(EXT), M);
    assert.ok(!EXT.startsWith(`${M}-`), "EXT must not share M's prefix");
    h.assertFakeCli(EXT, 1);
    // (b) `<M>-x` recorded under M2 → prefix says M, istate says M2
    ok(h.itda("start", MX, "--worker-of", M2, "-w", h.ws("mx")), "start <M>-x --worker-of M2");
    assert.equal(h.recordedManager(MX), M2);
    assert.ok(MX.startsWith(`${M}-`), "MX must share M's prefix");
    h.assertFakeCli(MX, 1);
  });

  /** Worker lines under `manager` in `itda tree -a` output. */
  const treeBlock = (out: string, manager: string): string[] => {
    const lines = out.split("\n");
    const at = lines.findIndex((l) => l.startsWith(`${manager} (manager)`));
    assert.ok(at >= 0, `${manager} not in tree\n${out}`);
    const block: string[] = [];
    for (let i = at + 1; i < lines.length && lines[i].trim(); i++) block.push(lines[i]);
    return block;
  };
  const has = (block: string[], w: string) => block.some((l) => l.includes(` ${w} (worker)`));

  test("tree follows istate, not the name prefix", () => {
    const r = h.itda("tree", "-a");
    ok(r, "itda tree");
    const underM = treeBlock(r.stdout, M);
    for (const w of [W1, W2, W3, W4, W5, EXT]) assert.ok(has(underM, w), `${w} under ${M}\n${r.stdout}`);
    assert.ok(!has(underM, MX), `${MX} must NOT be under ${M} (recorded under ${M2})\n${r.stdout}`);
    const underM2 = treeBlock(r.stdout, M2);
    assert.ok(has(underM2, MX), `${MX} under ${M2}\n${r.stdout}`);
    assert.ok(!has(underM2, EXT), r.stdout);
  });

  test("stop --dry-run lists istate-owned workers then the manager, stops nothing", () => {
    const r = h.itda("stop", M, "--dry-run");
    ok(r, "stop --dry-run");
    for (const s of [W1, W2, W3, W4, W5, EXT, M]) assert.match(r.stdout, new RegExp(`${s} \\((worker|manager)\\)`));
    assert.ok(!r.stdout.includes(` ${MX} (`), `${MX} must not be a stop target of ${M}\n${r.stdout}`);
    assert.ok(!r.stdout.includes(M2));
    for (const s of [M, W1, W5, EXT, MX]) assert.equal(h.isRunning(s), true, s);
  });

  test("stop cascade stops the istate subtree only (EXT stopped, <M>-x survives)", () => {
    ok(h.itda("stop", M), "stop cascade");
    for (const s of [M, W1, W2, W3, W4, W5, EXT]) assert.equal(h.isRunning(s), false, s);
    for (const s of [M2, M3, MX]) assert.equal(h.isRunning(s), true, s);
  });

  test("legacy manager (isesh start, no ITDA_SESSION): worker from inside it via tmux", () => {
    ok(h.isesh("start", LEG, "-p", "tda-manager", "-w", h.ws("leg"), "-d"), "isesh start legacy manager");
    assert.equal(h.sessionEnv(LEG, "ITDA_SESSION"), undefined);
    h.assertFakeCli(LEG, 1);
    const r = h.itdaInPane(LEG, ["start", LEGW]);
    ok(r, "itda start in legacy manager pane");
    assert.equal(h.recordedManager(LEGW), LEG);
    assert.equal(h.config(LEGW)?.workspace, h.ws("leg"));
    h.assertFakeCli(LEGW, 1);
  });
});
