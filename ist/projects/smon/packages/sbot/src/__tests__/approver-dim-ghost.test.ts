import { describe, it, expect } from 'vitest';
import { screenText, approverInputText, approverInputHoldsRequest, approverBlocker, approverBusy } from '../approverScreen.js';

/**
 * 2.7.0-beta.2: Claude Code draws its input-box auto-suggestion (ghost text) in
 * SGR 2 (dim): `❯ ESC[2m…ESC[0m`. A plain capture shows it as typed input, so
 * approver-input-stuck could fire on an empty box. The input-box checks now get
 * an ANSI capture (`-e`) and drop dim text. Real (non-dim) leftovers still count.
 *
 * Fixtures are real `tmux capture-pane -p -e` screens (read-only captures,
 * 2026-10-30; claude-code v2.1.314):
 *   PASTED_STUCK : ist--sbot-win-dev-e2e-approver — a real `[Pasted text #34]` left in the box.
 *   GHOST_ONLY   : the input box + footer of ist--general-mgr with a dim suggestion
 *                  (no approver showed one during a 5-min read-only watch of all 26).
 *   TEXT_GHOST   : PASTED_STUCK's real input line with GHOST_ONLY's dim run appended
 *                  (typed text followed by a suggestion; same escape bytes as observed).
 */

const RULE = '\x1b[38;5;244m─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────\n';

const PASTED_STUCK =
  '\x1b[38;5;174m ▐\x1b[48;5;16m▛███▛█\x1b[39m\x1b[49m   \x1b[1mClaude\x1b[0m \x1b[1mCode\x1b[0m \x1b[38;5;246mv2.1.314\x1b[39m\n' +
  '\x1b[38;5;174m▝▜\x1b[48;5;16m█████\x1b[49m█▀\x1b[39m  \x1b[38;5;246mOpus\x1b[39m \x1b[38;5;246m5.5\x1b[39m \x1b[38;5;246m·\x1b[39m \x1b[38;5;246mClaude\x1b[39m \x1b[38;5;246mMax\x1b[39m\n' +
  '\x1b[38;5;174m ▝▝\x1b[39m   \x1b[38;5;174m▝▝\x1b[39m   \x1b[38;5;246m~/.ist/sbot/workspace\x1b[39m\n\n\n' +
  '\x1b[38;5;246m\x1b[48;5;237m❯\x1b[39m \x1b[38;5;231m/clear\x1b[39m\n\n' +
  '\x1b[38;5;244m\x1b[49m─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────\n' +
  '\x1b[39m❯ [Pasted text #34 +59 lines]\n' +
  RULE +
  '\x1b[39m  \x1b[38;5;246mpaste again to expand\x1b[39m\n';

const GHOST_ONLY =
  '\x1b[38;5;246m✻\x1b[39m \x1b[38;5;246mChurned for 43s · done 5:13 PM\x1b[39m\n\n' +
  RULE +
  '\x1b[39m❯ \x1b[2m응, 그 방향으로 설계안부터 받아와\x1b[0m\n' +
  RULE +
  '\x1b[39m  \x1b[38;5;246m⏸\x1b[39m \x1b[38;5;246mmanual\x1b[39m \x1b[38;5;246mmode\x1b[39m \x1b[38;5;246mon\x1b[39m \x1b[38;5;246m·\x1b[39m \x1b[38;5;246m?\x1b[39m \x1b[38;5;246mfor\x1b[39m \x1b[38;5;246mshortcuts\x1b[39m \x1b[38;5;246m·\x1b[39m \x1b[38;5;246m←\x1b[39m \x1b[38;5;246m1\x1b[39m \x1b[38;5;246magent\x1b[39m\n';

const TEXT_GHOST = PASTED_STUCK.replace(
  '\x1b[39m❯ [Pasted text #34 +59 lines]\n',
  '\x1b[39m❯ [Pasted text #34 +59 lines]\x1b[2m 응, 그 방향으로 설계안부터 받아와\x1b[0m\n'
);

describe('approver input box: dim ghost text is not input', () => {
  it('(a) dim suggestion only, empty box → not a leftover', () => {
    expect(approverInputText(GHOST_ONLY)).toBe('');
    expect(approverInputHoldsRequest(GHOST_ONLY)).toBe(false);
    // The old plain view saw the suggestion as typed text:
    expect(screenText(GHOST_ONLY)).toContain('❯ 응, 그 방향으로 설계안부터 받아와');
  });

  it('(a) a ghost that looks like an sbot request is still not a leftover', () => {
    const ghostReq = GHOST_ONLY.replace('응, 그 방향으로 설계안부터 받아와', '[SBOT_REQ] req-x [Pasted text #1 +3 lines]');
    expect(approverInputHoldsRequest(ghostReq)).toBe(false);
    expect(approverInputHoldsRequest(screenText(ghostReq))).toBe(true); // plain capture: false positive
  });

  it('(b) real [Pasted text #N] → leftover', () => {
    expect(approverInputText(PASTED_STUCK)).toBe('[Pasted text #34 +59 lines]');
    expect(approverInputHoldsRequest(PASTED_STUCK)).toBe(true);
  });

  it('(c) real text followed by a dim suggestion → leftover, suggestion dropped', () => {
    expect(approverInputText(TEXT_GHOST)).toBe('[Pasted text #34 +59 lines]');
    expect(approverInputHoldsRequest(TEXT_GHOST)).toBe(true);
  });

  it('ANSI and plain captures judge the same when there is no dim text', () => {
    for (const s of [PASTED_STUCK]) {
      expect(approverInputText(s)).toBe(approverInputText(screenText(s)));
      expect(approverInputHoldsRequest(s)).toBe(approverInputHoldsRequest(screenText(s)));
      expect(approverBlocker(s)).toBe(approverBlocker(screenText(s)));
      expect(approverBusy(s)).toBe(approverBusy(screenText(s)));
    }
  });

  it('blocker / busy keep dim text (a dim footer or status line still counts)', () => {
    const dimFooter = GHOST_ONLY.replace(/\n$/, '\n\x1b[2m Esc to cancel · Tab to amend\x1b[0m\n');
    expect(approverBlocker(dimFooter)).toBe('dialog');
    const dimBusy = GHOST_ONLY.replace(/\n$/, '\n\x1b[2m  ✻ Thinking… (esc to interrupt)\x1b[0m\n');
    expect(approverBusy(dimBusy)).toBe(true);
  });
});

describe('screenText (SGR parsing)', () => {
  it('extended colours: the 2 in 38;2;r;g;b / 38;5;2 is not dim', () => {
    expect(screenText('a\x1b[38;2;10;20;30mB\x1b[39mc', true)).toBe('aBc');
    expect(screenText('a\x1b[38;5;2mB\x1b[39mc', true)).toBe('aBc');
    expect(screenText('a\x1b[48;5;2;2mB\x1b[22mc', true)).toBe('ac'); // 48;5;2 then real 2 (dim)
  });
  it('dim ends at 22, 0 and ESC[m; combined params', () => {
    expect(screenText('x\x1b[2my\x1b[22mz', true)).toBe('xz');
    expect(screenText('x\x1b[1;2my\x1b[0mz', true)).toBe('xz');
    expect(screenText('x\x1b[2my\x1b[mz', true)).toBe('xz');
    expect(screenText('x\x1b[2my\x1b[39mw\x1b[0mz', true)).toBe('xz'); // colour change keeps dim
  });
  it('dropDim=false keeps all text; plain input is returned unchanged', () => {
    expect(screenText('x\x1b[2my\x1b[0mz')).toBe('xyz');
    expect(screenText('plain ❯ text')).toBe('plain ❯ text');
  });
  it('OSC hyperlinks and 2-byte escapes are removed', () => {
    expect(screenText('a\x1b]8;;http://x\x07link\x1b]8;;\x07b\x1b(Bc')).toBe('alinkbc');
  });
});
