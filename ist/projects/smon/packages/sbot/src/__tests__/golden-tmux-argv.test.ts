import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * tmux-dip regression gate (1): the tmux ARGV every src/tmux.ts surface emits.
 *
 * The expected argv arrays below are FIXED — they were captured from the legacy
 * `execSync('<shell string>')` implementation by running each command string
 * through a real bash (`tmux` replaced by an argv printer), i.e. exactly the
 * arguments tmux received. Only the capture HARNESS may change across the
 * terminal-backend migration; the GOLDEN table must pass unchanged.
 */

const calls: string[][] = [];
let reply: { stdout?: string; fail?: boolean } = {};

// Harness (post-migration): capture the argv at the backend's runArgv seam.
import { setTerminalExecutor } from '../terminal.js';
setTerminalExecutor({
  async runArgv(file: string, args: string[]) {
    if (file !== 'tmux') throw new Error(`unexpected ${file}`);
    calls.push(args);
    if (reply.fail) throw new Error('tmux failed');
    return { stdout: reply.stdout ?? '', stderr: '' };
  },
});

import * as tmux from '../tmux.js';

beforeEach(() => {
  calls.length = 0;
  reply = {};
});

const T = '=ist--w:0.0';
const GOLDEN: Array<{ name: string; run: () => unknown; argv: string[][] }> = [
  { name: 'sessionExists(w)', run: () => tmux.sessionExists('w'), argv: [['has-session', '-t', '=ist--w']] },
  { name: 'sessionExists(ist--w) keeps prefix', run: () => tmux.sessionExists('ist--w'), argv: [['has-session', '-t', '=ist--w']] },
  { name: 'listSessions', run: () => tmux.listSessions(), argv: [['list-sessions', '-F', '#{session_name}']] },
  { name: 'capturePane default 100', run: () => tmux.capturePane('w'), argv: [['capture-pane', '-t', T, '-p', '-S', '-100']] },
  { name: 'capturePane lines=0 (session.ts)', run: () => tmux.capturePane('ist--sbot-w-approver', 0, 0, 0), argv: [['capture-pane', '-t', '=ist--sbot-w-approver:0.0', '-p', '-S', '-0']] },
  // 2.7.0-beta.2 (new call shape, not a change of an old one): the approver input-box
  // checks capture WITH escapes (`-e`) so dim ghost text can be told from typed input.
  // The plain capturePane argv above is unchanged.
  { name: 'capturePane ansi lines=0 (session.ts input-box checks, -e)', run: () => tmux.capturePane('ist--sbot-w-approver', 0, 0, 0, { ansi: true }), argv: [['capture-pane', '-t', '=ist--sbot-w-approver:0.0', '-p', '-e', '-S', '-0']] },
  { name: 'capturePane lines=50 w1.p2', run: () => tmux.capturePane('w', 1, 2, 50), argv: [['capture-pane', '-t', '=ist--w:1.2', '-p', '-S', '-50']] },
  { name: 'captureVisiblePane', run: () => tmux.captureVisiblePane('w'), argv: [['capture-pane', '-t', T, '-p']] },
  { name: 'sendKeys text + Enter', run: () => tmux.sendKeys('w', 'hello world'), argv: [['send-keys', '-t', T, 'hello world', 'Enter']] },
  { name: 'sendKeys no Enter', run: () => tmux.sendKeys('w', 'y', 0, 0, false), argv: [['send-keys', '-t', T, 'y']] },
  { name: 'sendKeys quoted ; | & stay literal', run: () => tmux.sendKeys('w', 'a; b | c && d'), argv: [['send-keys', '-t', T, 'a; b | c && d', 'Enter']] },
  { name: 'sendKeys pre-escaped \\" \\\\ \\$', run: () => tmux.sendKeys('w', 'say \\"hi\\" \\\\ \\$X', 0, 0, false), argv: [['send-keys', '-t', T, 'say "hi" \\ $X']] },
  { name: 'sendKeys other backslash kept', run: () => tmux.sendKeys('w', 'a\\b', 0, 0, false), argv: [['send-keys', '-t', T, 'a\\b']] },
  { name: 'sendKey Enter', run: () => tmux.sendKey('w', 'Enter'), argv: [['send-keys', '-t', T, 'Enter']] },
  { name: 'sendKey Escape', run: () => tmux.sendKey('w', 'Escape'), argv: [['send-keys', '-t', T, 'Escape']] },
  { name: 'sendKey C-c', run: () => tmux.sendKey('w', 'C-c'), argv: [['send-keys', '-t', T, 'C-c']] },
  { name: 'sendKey Down', run: () => tmux.sendKey('w', 'Down'), argv: [['send-keys', '-t', T, 'Down']] },
  { name: 'sendKey BTab', run: () => tmux.sendKey('w', 'BTab'), argv: [['send-keys', '-t', T, 'BTab']] },
  { name: 'sendKey M-Enter', run: () => tmux.sendKey('w', 'M-Enter'), argv: [['send-keys', '-t', T, 'M-Enter']] },
  { name: 'sendKey digit 2', run: () => tmux.sendKey('w', '2'), argv: [['send-keys', '-t', T, '2']] },
  { name: 'sendKey y', run: () => tmux.sendKey('w', 'y'), argv: [['send-keys', '-t', T, 'y']] },
  { name: 'sendApproval', run: () => tmux.sendApproval('ist--w'), argv: [['send-keys', '-t', T, 'Enter']] },
  { name: 'sendRejection', run: () => tmux.sendRejection('w'), argv: [['send-keys', '-t', T, 'n', 'Enter']] },
  { name: 'sendEscape', run: () => tmux.sendEscape('w', 0, 1), argv: [['send-keys', '-t', '=ist--w:0.1', 'Escape']] },
  { name: 'getLastLines', run: () => tmux.getLastLines('w', 20), argv: [['capture-pane', '-t', T, '-p', '-S', '-20']] },
  { name: 'getPaneDimensions', run: () => tmux.getPaneDimensions('w'), argv: [['display', '-t', T, '-p', '#{pane_width} #{pane_height}']] },
];

describe('golden: tmux argv per sbot surface (byte-identical across the backend migration)', () => {
  for (const g of GOLDEN) {
    it(g.name, async () => {
      await g.run();
      expect(calls).toEqual(g.argv);
    });
  }
});

describe('backend intentional changes (gate 4) — differ from legacy on purpose', () => {
  it('sendKeys text: $VAR / $(…) / backticks reach tmux literally (legacy shell expanded them)', async () => {
    await tmux.sendKeys('w', 'echo $HOME $(id -u) `pwd`', 0, 0, false);
    expect(calls).toEqual([['send-keys', '-t', T, 'echo $HOME $(id -u) `pwd`']]);
  });
  it('sendKey: an unquoted control operator / command substitution is refused → false, no tmux call', async () => {
    expect(await tmux.sendKey('w', 'a;b')).toBe(false);
    expect(await tmux.sendKey('w', '$(id)')).toBe(false);
    expect(await tmux.sendKey('w', 'x|y')).toBe(false);
    expect(calls).toEqual([]);
  });
  it('sendKey: $VAR in a key name is not expanded', async () => {
    await tmux.sendKey('w', '$KEY');
    expect(calls).toEqual([['send-keys', '-t', T, '$KEY']]);
  });
});

describe('golden: return values', () => {
  it('sessionExists true / false on tmux error', async () => {
    expect(await tmux.sessionExists('w')).toBe(true);
    reply = { fail: true };
    expect(await tmux.sessionExists('w')).toBe(false);
  });
  it('listSessions parses lines, [] on error', async () => {
    reply = { stdout: 'ist--a\nist--b\n\n' };
    expect(await tmux.listSessions()).toEqual(['ist--a', 'ist--b']);
    reply = { fail: true };
    expect(await tmux.listSessions()).toEqual([]);
  });
  it('capturePane returns stdout verbatim, "" on error', async () => {
    reply = { stdout: 'line1\nline2\n' };
    expect(await tmux.capturePane('w')).toBe('line1\nline2\n');
    expect(await tmux.captureVisiblePane('w')).toBe('line1\nline2\n');
    reply = { stdout: '❯ \x1b[2mghost\x1b[0m\n' };
    expect(await tmux.capturePane('w', 0, 0, 0, { ansi: true })).toBe('❯ \x1b[2mghost\x1b[0m\n'); // raw, escapes kept
    reply = { fail: true };
    expect(await tmux.capturePane('w')).toBe('');
    expect(await tmux.captureVisiblePane('w')).toBe('');
    expect(await tmux.capturePane('w', 0, 0, 0, { ansi: true })).toBe('');
  });
  it('getLastLines drops empty lines', async () => {
    reply = { stdout: 'a\n\nb\n' };
    expect(await tmux.getLastLines('w')).toEqual(['a', 'b']);
  });
  it('send* return true / false on tmux error', async () => {
    expect(await tmux.sendKeys('w', 'x')).toBe(true);
    expect(await tmux.sendKey('w', 'Enter')).toBe(true);
    expect(await tmux.sendApproval('w')).toBe(true);
    expect(await tmux.sendEscape('w')).toBe(true);
    expect(await tmux.sendRejection('w')).toBe(true);
    reply = { fail: true };
    expect(await tmux.sendKeys('w', 'x')).toBe(false);
    expect(await tmux.sendKey('w', 'Enter')).toBe(false);
    expect(await tmux.sendApproval('w')).toBe(false);
    expect(await tmux.sendEscape('w')).toBe(false);
    expect(await tmux.sendRejection('w')).toBe(false);
  });
  it('getPaneDimensions parses "W H", null on error', async () => {
    reply = { stdout: '120 40\n' };
    expect(await tmux.getPaneDimensions('w')).toEqual({ width: 120, height: 40 });
    reply = { fail: true };
    expect(await tmux.getPaneDimensions('w')).toBeNull();
  });
  it('toTmuxSessionName', () => {
    expect(tmux.toTmuxSessionName('w')).toBe('ist--w');
    expect(tmux.toTmuxSessionName('ist--w')).toBe('ist--w');
  });
});
