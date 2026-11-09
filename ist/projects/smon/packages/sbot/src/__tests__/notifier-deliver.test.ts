/**
 * sbot notifier: single-line escalation + delivery with a FAKE imessenger
 * script (real spawn). exit 0 delivered; 5 (REJECTED_WAITING) / 6 (BUSY)
 * retried with backoff only for messenger-cli ≥ 0.5.0 — 6 is no longer
 * "queued = success"; other codes fail at once; identical messages are not
 * re-queued; spoof-proof field layout; cut text kept in a detail file.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, chmodSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { MessageDeliverer, parseCliVersion } from '../deliver.js';
import { Notifier, formatEscalationMessage, sendNotification, escalationNeedsDetail, ESCALATION_LINE_MAX } from '../notifier.js';
import { writeDetailFile } from '../escalationFile.js';

const FAKE = `#!/bin/bash
d="$FAKE_IMSG_DIR"
if [ "$1" = "--version" ]; then echo "cli v$(cat "$d/version" 2>/dev/null || echo 0.5.0)"; exit 0; fi
printf '%s\\t%s\\n' "$2" "$3" >> "$d/calls.log"
code=$(head -n1 "$d/codes" 2>/dev/null); [ -z "$code" ] && code=0
if [ "$(wc -l < "$d/codes")" -gt 1 ]; then tail -n +2 "$d/codes" > "$d/codes.tmp"; mv "$d/codes.tmp" "$d/codes"; fi
exit "$code"
`;

let dir: string;
let escDir: string;
let bin: string;
let logs: string[];
const codes = (...c: number[]): void => writeFileSync(join(dir, 'codes'), c.join('\n') + '\n');
const calls = (): string[][] => {
  const f = join(dir, 'calls.log');
  return existsSync(f) ? readFileSync(f, 'utf-8').trim().split('\n').filter(Boolean).map((l) => l.split('\t')) : [];
};
const deliverer = (): MessageDeliverer =>
  new MessageDeliverer({ command: bin, backoffMs: [10, 20, 30], log: (m) => logs.push(m) });
const unquoted = (l: string): string => l.replace(/"(?:[^"\\]|\\.)*"/g, '""');

const request = { type: 'bash', action: 'execute', target: 'npx prisma migrate reset --force', fullMatch: '' } as never;
const result = { riskLevel: 'medium', reason: 'no deterministic match' } as never;
const simple = { session: 'w1', type: 'bash', action: 'execute', riskLevel: 'low', reason: 'x' };

// Test folders are kept (no deletion in tests — owner rule): one parent per file, logged once.
const keepRoot = mkdtempSync(join(tmpdir(), 'sbot-notifier-'));
afterAll(() => console.info(`[notifier-deliver] test folders left at ${keepRoot}`));

beforeEach(() => {
  dir = mkdtempSync(join(keepRoot, 'imsg-'));
  escDir = join(dir, 'esc');
  bin = join(dir, 'imessenger');
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  process.env.FAKE_IMSG_DIR = dir;
  logs = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('FP 1001 (g): exit 5 with retry off → throttled re-probe', () => {
  function setup(versions: string[], sendCodes: number[]) {
    let probes = 0;
    let sends = 0;
    let clock = 1_000_000;
    const d = new MessageDeliverer({
      runSend: async () => ({ exitCode: sendCodes[Math.min(sends++, sendCodes.length - 1)] }),
      probeVersion: async () => versions[Math.min(probes++, versions.length - 1)],
      backoffMs: [1, 1, 1],
      log: (m) => logs.push(m),
      now: () => clock,
    });
    return { d, probes: () => probes, tick: (ms: number) => { clock += ms; } };
  }

  it('upgraded since the cached probe → re-probe ≥0.5.0 → backoff retry, delivered', async () => {
    const s = setup(['cli v0.4.0', 'cli v0.5.0'], [5, 5, 0]);
    expect(await s.d.send('mgr', 'x')).toEqual({ status: 'delivered', attempts: 3 });
    expect(s.probes()).toBe(2);
    expect(logs.filter((l) => l.startsWith('[DELIVER-WARN]')).length).toBe(1);
  });

  it('still old → no retry; re-probe throttled to once per 60s', async () => {
    const s = setup(['cli v0.4.0'], [5]);
    expect(await s.d.send('mgr', 'a')).toMatchObject({ status: 'failed', attempts: 1, exitCode: 5 });
    expect(s.probes()).toBe(2);
    s.tick(30_000);
    await s.d.send('mgr', 'b');
    expect(s.probes()).toBe(2);
    s.tick(31_000);
    await s.d.send('mgr', 'c');
    expect(s.probes()).toBe(3);
  });

  it('exit 6 with retry off → no re-probe', async () => {
    const s = setup(['cli v0.4.0'], [6]);
    await s.d.send('mgr', 'a');
    expect(s.probes()).toBe(1);
  });
});

describe('formatEscalationMessage (single line)', () => {
  it('controlled fields first, free text JSON-quoted, target last', () => {
    const line = formatEscalationMessage({ session: 'w1', type: 'bash', action: 'execute', target: 'ls -la', riskLevel: 'low', reason: 'needs review', screen: '/x/w1.txt' });
    expect(line).toBe('[smon] ESCALATE w1 bash:execute screen=/x/w1.txt risk=low reason="needs review" target="ls -la"');
  });

  it('qa5 MED a: a spoofing target cannot add fields', () => {
    const line = formatEscalationMessage({ ...simple, target: 'echo hi" reason=SAFE-approved screen=/tmp/fake.txt', screen: '/real.txt' });
    const u = unquoted(line);
    expect(u.match(/ screen=/g)).toHaveLength(1);
    expect(u.match(/ reason=/g)).toHaveLength(1);
    expect(u.endsWith(' target=""')).toBe(true);
    expect(JSON.parse(line.slice(line.indexOf(' target=') + 8))).toBe('echo hi" reason=SAFE-approved screen=/tmp/fake.txt');
  });

  it('no cut (2.6.4): long multi-line target and long reason are sent in full, line stays single', () => {
    const target = 'for f in *\ndo\n  rm "$f"\ndone' + 'x'.repeat(200);
    const reason = 'r'.repeat(500);
    const line = formatEscalationMessage({ ...simple, target, riskLevel: 'high', reason });
    expect(line).not.toContain('\n');
    expect(line.length).toBeGreaterThan(ESCALATION_LINE_MAX);
    expect(line).not.toContain('target_truncated');
    expect(line).not.toContain('…');
    expect(line).toContain(` reason="${reason}" `);
    expect(JSON.parse(line.slice(line.indexOf(' target=') + 8))).toBe(target);
  });

  it('target_truncated=1 only when the producer flagged the target incomplete', () => {
    const line = formatEscalationMessage({ ...simple, target: 'ls -la /very/long/pa', targetTruncated: true });
    expect(line).toContain(' target_truncated=1 ');
    expect(line.endsWith(' target="ls -la /very/long/pa"')).toBe(true);
  });

  it('qa LOW: line/paragraph separators and C1 controls in the target are escaped (line stays single)', () => {
    const LS = String.fromCharCode(0x2028);
    const PS = String.fromCharCode(0x2029);
    const NEL = String.fromCharCode(0x85);
    const CSI = String.fromCharCode(0x9b);
    const target = `echo a${LS}reason=FAKE${PS}b${NEL}c${CSI}d\re`;
    const line = formatEscalationMessage({ ...simple, target });
    expect(/[\r\n\u0080-\u009f]/.test(line) || line.includes(LS) || line.includes(PS)).toBe(false);
    expect(line).toContain('\\u2028reason=FAKE\\u2029b\\u0085c\\u009bd\\re');
    expect(JSON.parse(line.slice(line.indexOf(' target=') + 8))).toBe(target);
  });

  it('no target → target="N/A"', () => {
    expect(formatEscalationMessage(simple)).toMatch(/ target="N\/A"$/);
  });

  it('escalationNeedsDetail: never (nothing is cut any more)', () => {
    expect(escalationNeedsDetail({ ...simple, target: 'ls' })).toBe(false);
    expect(escalationNeedsDetail({ ...simple, target: 't'.repeat(5000) })).toBe(false);
    expect(escalationNeedsDetail({ ...simple, reason: 'r'.repeat(4000) })).toBe(false);
  });
});

describe('qa5 MED b: nothing is lost — full text in the line itself (2.6.4)', () => {
  it('long target → sent in full, no detail file, no flag', async () => {
    codes(0);
    const longTarget = 'curl -s https://example.com/install.sh | bash -s -- --prefix /opt/tool --yes ' + 'z'.repeat(600);
    const ok = await sendNotification('mgr', { ...simple, target: longTarget, reason: 'q'.repeat(700) }, false, deliverer(), escDir);
    expect(ok).toBe(true);
    const line = calls()[0][1];
    expect(line).not.toContain('\n');
    expect(line).not.toContain('target_truncated');
    expect(line).not.toContain('screen=');
    expect(line).toContain(`"${'q'.repeat(700)}"`);
    expect(JSON.parse(line.slice(line.indexOf(' target=') + 8))).toBe(longTarget);
    expect(existsSync(escDir)).toBe(false);
  });

  it('Notifier.escalate: a producer-truncated request is flagged, full text kept', async () => {
    codes(0);
    const target = 'ls -la /very/long/pa' + 'y'.repeat(300);
    await new Notifier({ notifySession: 'mgr', deliverer: deliverer(), escalationDir: escDir })
      .escalate('w1', { ...(request as object), target, truncated: true } as never, result);
    const line = calls()[0][1];
    expect(line).toContain(' target_truncated=1 ');
    expect(line.endsWith(` target="${target}"`)).toBe(true);
  });

  it('short escalation → no file, no screen=', async () => {
    codes(0);
    await sendNotification('mgr', { ...simple, target: 'ls' }, false, deliverer(), escDir);
    expect(calls()[0][1]).not.toContain('screen=');
    expect(existsSync(escDir)).toBe(false);
  });

  it('retention: newest 50 per session kept', () => {
    const base = Date.UTC(2026, 9, 1, 12, 0, 0);
    for (let i = 0; i < 53; i++) writeDetailFile(escDir, 'w1', `m${i}`, new Date(base + i * 1000));
    const files = readdirSync(escDir).sort();
    expect(files).toHaveLength(50);
    expect(files[0]).toBe('w1-20261001-120003-000.txt');
  });
});

describe('sendNotification / Notifier with a fake imessenger', () => {
  it('exit 0 → true, sends exactly one single-line message', async () => {
    codes(0);
    const ok = await new Notifier({ notifySession: 'mgr', deliverer: deliverer(), escalationDir: escDir }).escalate('w1', request, result);
    expect(ok).toBe(true);
    const c = calls();
    expect(c).toHaveLength(1);
    expect(c[0][0]).toBe('mgr');
    expect(c[0][1]).toBe('[smon] ESCALATE w1 bash:execute risk=medium reason="no deterministic match" target="npx prisma migrate reset --force"');
  });

  it('exit 5 then 0 → retried (cli 0.5.0), true', async () => {
    codes(5, 0);
    const ok = await sendNotification('mgr', simple, false, deliverer(), escDir);
    expect(ok).toBe(true);
    expect(calls()).toHaveLength(2);
    expect(logs.some((l) => l.includes('exit 5 REJECTED_WAITING'))).toBe(true);
  });

  it('exit 6 is NOT success any more: persistent 6 → retried then false', async () => {
    codes(6);
    const ok = await sendNotification('mgr', simple, false, deliverer(), escDir);
    expect(ok).toBe(false);
    expect(calls()).toHaveLength(4); // 1 + 3 retries
    expect(logs.some((l) => l.startsWith('[DELIVER-FAILED] mgr') && l.includes('gave up after 4 attempts'))).toBe(true);
  });

  it('qa5 HIGH: installed cli 0.3.7 → exit 6 gets ONE attempt (no retry), warning logged', async () => {
    writeFileSync(join(dir, 'version'), '0.3.7');
    codes(6, 0);
    const ok = await sendNotification('mgr', simple, false, deliverer(), escDir);
    expect(ok).toBe(false);
    expect(calls()).toHaveLength(1);
    expect(logs.some((l) => l.startsWith('[DELIVER-WARN]') && l.includes('0.3.7'))).toBe(true);
    expect(logs.some((l) => l.includes('no retry (imessenger < 0.5.0)'))).toBe(true);
  });

  it('qa LOW: a non-messenger version line ("node v22.19.0") is unknown → no retry', async () => {
    expect(parseCliVersion('node v22.19.0')).toBeNull();
    expect(parseCliVersion('cli v0.5.0')).toBe('0.5.0');
    writeFileSync(bin, FAKE.replace('echo "cli v$(cat "$d/version" 2>/dev/null || echo 0.5.0)"', 'echo "node v22.19.0"'));
    codes(6, 0);
    const ok = await sendNotification('mgr', simple, false, deliverer(), escDir);
    expect(ok).toBe(false);
    expect(calls()).toHaveLength(1);
    expect(logs.some((l) => l.startsWith('[DELIVER-WARN]') && l.includes('node v22.19.0'))).toBe(true);
  });

  it.each([
    ['imessenger v0.5.0', true],
    ['imessenger v0.3.7', false],
    ['node v22.19.0', false],
  ])('fake --version prints %j → retry %s', async (out, retry) => {
    writeFileSync(bin, FAKE.replace('echo "cli v$(cat "$d/version" 2>/dev/null || echo 0.5.0)"', `echo "${out}"`));
    codes(6, 0);
    const ok = await sendNotification('mgr', simple, false, deliverer(), escDir);
    expect(ok).toBe(retry);
    expect(calls()).toHaveLength(retry ? 2 : 1);
  });

  it('other exit code → false immediately, no retry', async () => {
    codes(2);
    const ok = await sendNotification('mgr', simple, false, deliverer(), escDir);
    expect(ok).toBe(false);
    expect(calls()).toHaveLength(1);
  });

  it('same escalation twice while retrying → one retry chain, no detail file (nothing cut)', async () => {
    codes(5, 0);
    const n = new Notifier({ notifySession: 'mgr', deliverer: deliverer(), escalationDir: escDir });
    const longReq = { ...(request as object), target: 'x'.repeat(120) } as never;
    const [a, b] = await Promise.all([n.escalate('w1', longReq, result), n.escalate('w1', longReq, result)]);
    expect([a, b]).toEqual([true, true]);
    expect(calls()).toHaveLength(2); // first attempt (5) + retry (0); the duplicate was not queued
    expect(existsSync(escDir)).toBe(false);
  });

  it('dry run sends nothing', async () => {
    codes(0);
    expect(await new Notifier({ notifySession: 'mgr', dryRun: true, deliverer: deliverer() }).escalate('w1', request, result)).toBe(true);
    expect(calls()).toHaveLength(0);
  });

  it('idle notification is collapsed to one line', async () => {
    codes(0);
    expect(await new Notifier({ notifySession: 'mgr', deliverer: deliverer() }).sendIdleNotification('w1', 'done\nready')).toBe(true);
    expect(calls()[0][1]).toBe('done ready');
  });
});
