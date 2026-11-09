import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import { applyDetectorLines, emptyReplay, pickDetectorFiles } from "../src/status/detectorEvents";
import { collectSmonRoles, isSmonFileFresh, mergeSmonFiles, parseSmonLiveFile } from "../src/status/smonLive";
import { buildMessengerEdges, parseSendArgv } from "../src/status/messengerEdges";

const FIX = path.join(__dirname, "..", "..", "test", "fixtures");
const fx = (n: string) => fs.readFileSync(path.join(FIX, n), "utf-8");

test("detector replay: state, since, ended, broken lines, NUL padding", () => {
  const r = emptyReplay();
  applyDetectorLines(r, fx("detector-day1.jsonl"));
  applyDetectorLines(r, fx("detector-day2.jsonl"));
  const mgr = r.sessions.get("mgr")!;
  assert.equal(mgr.state, "idle");
  assert.equal(mgr.since, Date.parse("2026-10-19T00:10:00.000Z")); // idle→idle does not reset since
  const w1 = r.sessions.get("mgr-w1")!;
  assert.equal(w1.state, "waiting");
  assert.equal(w1.since, Date.parse("2026-10-18T10:03:00.000Z"));
  const gone = r.sessions.get("gone")!;
  assert.equal(gone.ended, true);
  assert.equal(gone.endReason, "tmux_gone");
  assert.equal(r.linesSkipped, 1);
  assert.equal(r.lastEventAt, Date.parse("2026-10-19T00:10:00.000Z"));
});

test("detector replay: daemon restart resets live sessions to unknown", () => {
  const r = emptyReplay();
  applyDetectorLines(r, fx("detector-day1.jsonl"));
  applyDetectorLines(
    r,
    '{"v":1,"ts":"2026-10-18T12:00:00.000Z","run":"r2","seq":1,"event":"daemon_start","session":""}\n' +
      '{"v":1,"ts":"2026-10-18T12:00:00.100Z","run":"r2","seq":2,"event":"snapshot","session":"mgr"}\n',
  );
  assert.equal(r.sessions.get("mgr")!.state, "unknown");
  assert.equal(r.sessions.get("gone")!.ended, true);
  applyDetectorLines(r, '{"v":1,"ts":"2026-10-18T12:01:00.000Z","run":"r2","seq":3,"event":"status","session":"mgr","from":"idle","to":"active"}\n');
  assert.equal(r.sessions.get("mgr")!.state, "active");
});

test("pickDetectorFiles: walks back to a daemon_start, bounded", () => {
  const names = ["2026-10-15.jsonl", "2026-10-16.jsonl", "2026-10-18.jsonl", "2026-10-19.jsonl", "junk.txt"];
  assert.deepEqual(pickDetectorFiles(names, (n) => n === "2026-10-16.jsonl"), ["2026-10-16.jsonl", "2026-10-18.jsonl", "2026-10-19.jsonl"]);
  assert.deepEqual(pickDetectorFiles(names, () => true), ["2026-10-18.jsonl", "2026-10-19.jsonl"]);
  assert.equal(pickDetectorFiles(names, () => false, 2, 3).length, 3);
});

test("smon: parse, freshness, merge prefers most informative entry", () => {
  const a = parseSmonLiveFile(fx("smon-a.json"))!;
  const b = parseSmonLiveFile(fx("smon-b.json"))!;
  assert.equal(parseSmonLiveFile("{bad"), null);
  assert.equal(isSmonFileFresh(a, 60000, () => true), true);
  assert.equal(isSmonFileFresh(a, 90000, () => true), false); // 40s old
  assert.equal(isSmonFileFresh(a, 60000, () => false), false); // dead pid
  const m = mergeSmonFiles([a, b]);
  assert.equal(m.get("mgr-w1")!.state, "waiting");
  assert.equal(m.get("mgr-w1")!.waitingStatus, "escalated");
  assert.equal(m.get("mgr-w1")!.daemonPid, 200);
  assert.equal(m.get("mgr-w2")!.state, "stopped");
  const roles = collectSmonRoles([a, b]);
  assert.deepEqual([...roles.get("mgr-w1")!].sort(), ["approve", "primary"]);
});

test("messenger: argv parsing ignores free text mentions", () => {
  assert.deepEqual(parseSendArgv(["node", "/x/messenger-cli/dist/cli.js", "send", "w1", "hi"]), { target: "w1", from: undefined });
  assert.deepEqual(parseSendArgv(["/usr/bin/imessenger", "send", "--from", "mgr", "w1", "hi"]), { target: "w1", from: "mgr" });
  assert.equal(parseSendArgv(["claude.exe", "--system-prompt", "use imessenger send worker"]), null);
  assert.equal(parseSendArgv(["bash", "-c", "imessenger send w1 hi"]), null);
  assert.equal(parseSendArgv(["imessenger", "list"]), null);
});

test("messenger: sender resolved via tmux pane ancestry", () => {
  const procs = [
    { pid: 10, ppid: 1, etimes: 1000, argv: ["claude"] },
    { pid: 20, ppid: 10, etimes: 30, argv: ["bash", "-c", "imessenger send ist--mgr-w1 x"] },
    { pid: 30, ppid: 20, etimes: 30, argv: ["node", "/x/imessenger", "send", "mgr-w1", "x"] },
    { pid: 40, ppid: 1, etimes: 5, argv: ["node", "/x/imessenger", "send", "mgr-w2", "x"] }, // no pane → dropped
  ];
  const edges = buildMessengerEdges(procs, new Map([[10, "ist--mgr"]]), 100_000);
  assert.equal(edges.length, 1);
  assert.deepEqual(edges[0], { from: "mgr", to: "mgr-w1", pid: 30, startedAt: 70_000 });
});
