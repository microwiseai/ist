import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { extractBashHeader, findClosingParen } from '../bashHeader.js';
import { detectPermissionRequest } from '../patterns.js';

// Real screens captured from Claude Code v2.1.283 (tmux 160x50 / pane 150 cols)
// by a throwaway probe session, except multiline-41 (reconstructed with the
// same layout) and overflow-92-lines (visible pane, blank lines stripped).
const FX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'claude-2.1.283');
const fx = (name: string) => readFileSync(join(FX, name), 'utf8');

describe('findClosingParen', () => {
  it('ignores parens inside quotes, $( ) and escapes', () => {
    const s = 'python3 -c "print(1)" && echo \'a)b\' && echo \\) && x=$(date) )tail';
    expect(s.slice(findClosingParen(s))).toBe(')tail');
  });
  it('tracks $( inside double quotes', () => {
    const s = 'echo "$(ls (x))" )';
    expect(findClosingParen(s)).toBe(s.length - 1);
  });
  it('returns -1 when unbalanced (elision cut inside quotes)', () => {
    expect(findClosingParen('echo "abc…)')).toBe(-1);
  });
});

describe('extractBashHeader — probe fixtures (Claude Code 2.1.283)', () => {
  it('★ stale header: picks the PENDING command, not the completed one above it', () => {
    const r = extractBashHeader(fx('stale-header.txt'))!;
    expect(r.target).toBe('python3 -c "print(5)" && echo "(alpha|beta)" && echo STALE_CASE');
    expect(r.truncated).toBe(false);
    expect(r.source).toBe('body');
    expect(r.pendingCount).toBe(1);
    expect(r.headerPending).toBe(true);
  });

  it('★ stale header: detectPermissionRequest returns the pending command (was `echo "(done`)', () => {
    const req = detectPermissionRequest(fx('stale-header.txt'))!;
    expect(req.type).toBe('bash');
    expect(req.target).toBe('python3 -c "print(5)" && echo "(alpha|beta)" && echo STALE_CASE');
    expect(req.truncated).toBeUndefined();
  });

  it('ellipsis + wrapped: body gives the full command; soft-wrap joined without a newline', () => {
    const r = extractBashHeader(fx('ellipsis-wrapped.txt'))!;
    expect(r.source).toBe('body');
    expect(r.truncated).toBe(false);
    expect(r.target.startsWith('python3 -c "print(42)" && echo "(alpha|beta)" && echo PROBE_MARKER_2 && echo b')).toBe(true);
    expect(r.target.endsWith(' && echo TAIL_END_MARKER_2')).toBe(true);
    expect(r.target).not.toContain('\n');
    expect(r.target).not.toContain('…');
    expect(r.target).toMatch(/echo b{150,} && echo TAIL/);
  });

  it('ellipsis header alone (body removed) → truncated prefix', () => {
    const screen = fx('ellipsis-wrapped.txt').split('\n');
    const cut = screen.findIndex((l) => /^\s*Bash command/.test(l));
    const headerOnly = screen.slice(0, cut).join('\n');
    const r = extractBashHeader(headerOnly)!;
    expect(r.source).toBe('header');
    expect(r.truncated).toBe(true);
    expect(r.target.startsWith('python3 -c "print(42)" && echo "(alpha|beta)"')).toBe(true);
    expect(r.target).not.toContain('…');
  });

  it('parallel: two pending headers → dialog (first) command, pendingCount=2', () => {
    const r = extractBashHeader(fx('parallel.txt'))!;
    expect(r.target).toBe('python3 -c "print(101)" && echo PAR_A');
    expect(r.pendingCount).toBe(2);
    expect(r.truncated).toBe(false);
    const req = detectPermissionRequest(fx('parallel.txt'))!;
    expect(req.target).toBe('python3 -c "print(101)" && echo PAR_A');
  });

  it('multi-line (41 lines, │ gutter): real newlines preserved, header elision ignored', () => {
    const r = extractBashHeader(fx('multiline-41.txt'))!;
    expect(r.source).toBe('body');
    expect(r.truncated).toBe(false);
    const lines = r.target.split('\n');
    expect(lines).toHaveLength(42);
    expect(lines[0]).toBe('python3 -c "print(0)" ; python3 -c "print(1)" ; python3 -c "print(2)"');
    expect(lines[41]).toBe('echo LONG_TAIL_MARKER');
  });

  it('92-line overflow: title + head scrolled off → body-partial, truncated', () => {
    const r = extractBashHeader(fx('overflow-92-lines.txt'))!;
    expect(r.source).toBe('body-partial');
    expect(r.truncated).toBe(true);
    expect(r.target).toContain('echo HUGE_TAIL_MARKER');
    expect(r.target).not.toContain('print(7)');
    const req = detectPermissionRequest(fx('overflow-92-lines.txt'))!;
    expect(req.type).toBe('bash');
    expect(req.truncated).toBe(true);
  });

  it('non-permission modal with │ lines is not picked up by the scanner', () => {
    expect(extractBashHeader(fx('non-permission-modal.txt'))).toBeNull();
    // NOTE (pre-existing, unchanged by this branch): the legacy step 5.9
    // `recovered-menu-command` still maps this modal to a bash request whose
    // target is a menu label. Pinned here so a future fix is a visible change.
    const req = detectPermissionRequest(fx('non-permission-modal.txt'));
    expect(req?.fullMatch).toBe('recovered-menu-command');
    expect(req?.truncated).toBeUndefined();
  });
});

describe('extractBashHeader — synthetic edge cases', () => {
  const dialog = (cmdLines: string[]) => [
    '───────────────────────────────',
    ' Bash command',
    '',
    ...cmdLines,
    '   Some description',
    '',
    ' This command requires approval',
    '',
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    '   2. No',
    '',
    ' Esc to cancel · Tab to amend',
  ];

  it("★ stale ● Read header above a Bash dialog cannot hijack the request type", () => {
    const screen = [
      '● Read(/some/file.ts)',
      '  ⎿  Read 10 lines',
      '● Bash(git push origin main)',
      '  ⎿  Waiting…',
      '',
      ...dialog(['   git push origin main']),
    ].join('\n');
    const req = detectPermissionRequest(screen)!;
    expect(req.type).toBe('bash');
    expect(req.target).toBe('git push origin main');
  });

  it('★ stale completed Bash header with ")" does not win over pending header (no body)', () => {
    const screen = [
      '● Bash(ls (x))',
      '  ⎿  a b c',
      '● Bash(python3 -c "print(1)" && git push)',
      '  ⎿  Waiting…',
      '',
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      ' Esc to cancel',
    ].join('\n');
    const req = detectPermissionRequest(screen)!;
    expect(req.target).toBe('python3 -c "print(1)" && git push');
  });

  it('header/body disagreement → truncated (conservative)', () => {
    const screen = [
      '● Bash(echo one)',
      '  ⎿  Waiting…',
      '',
      ...dialog(['   echo two']),
    ].join('\n');
    const r = extractBashHeader(screen)!;
    expect(r.truncated).toBe(true);
  });

  it('header elided inside quotes (`echo "abc…)`) → truncated prefix', () => {
    const r = extractBashHeader(['● Bash(echo "abc…)', '  ⎿  Waiting…'].join('\n'))!;
    expect(r.target).toBe('echo "abc');
    expect(r.truncated).toBe(true);
  });

  it('wrapped header without elision joins continuation lines with a newline', () => {
    const r = extractBashHeader(['● Bash(cd /x && echo', '      hello)', '  ⎿  Waiting…'].join('\n'))!;
    expect(r.target).toBe('cd /x && echo\nhello');
    expect(r.truncated).toBe(false);
  });

  it('un-guttered short body (single line) is complete', () => {
    const r = extractBashHeader(dialog(['   npm test']).join('\n'))!;
    expect(r.target).toBe('npm test');
    expect(r.source).toBe('body');
    expect(r.truncated).toBe(false);
  });

  it('non-pending (completed) header only → weak result', () => {
    const r = extractBashHeader(['● Bash(ls)', '  ⎿  a b'].join('\n'))!;
    expect(r.strong).toBe(false);
    expect(r.headerPending).toBe(false);
  });

  it('legacy: plain header w/o Waiting still parsed; ")" inside quotes kept', () => {
    const req = detectPermissionRequest(
      ['● Bash(python3 -c "print(1)")', '', ' Do you want to proceed?', ' ❯ 1. Yes', ' Esc to cancel'].join('\n'),
    )!;
    expect(req.target).toBe('python3 -c "print(1)"');
    expect(req.truncated).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2.6.3 — real escalations of 2026-10-09 (`screen:` section of
// ~/.ist/smon/escalations/<name>.txt) + a live 2.1.295 capture.
// ─────────────────────────────────────────────────────────────────────────────
const ESC = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'escalations-1009');
const esc = (name: string) => readFileSync(join(ESC, `${name}.screen.txt`), 'utf8');
const FX295 = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'claude-2.1.295');

describe('2.6.3 escalation fixtures (2026-10-09)', () => {
  it('104411: │-guttered Claude note AFTER the closing ╌ is not the command', () => {
    const req = detectPermissionRequest(esc('smon-mgr-20261009-104411-416'), 'claude')!;
    expect(req.type).toBe('bash');
    expect(req.target).toBe("tr '\\0' ' ' < /proc/3848068/cmdline | sed 's|.*dist/index.js||'");
    expect(req.truncated).toBeUndefined();
  });
  it('104849: one-line command that fits is complete', () => {
    const req = detectPermissionRequest(esc('smon-mgr-20261009-104849-869'), 'claude')!;
    expect(req.target).toBe(
      'imessenger approve smon-mgr-a-sbot; sleep 3; smon gatekeeper start --shadow -d 2>&1 | tail -2; sleep 6; smon gatekeeper status 2>&1 | tail -4',
    );
    expect(req.truncated).toBeUndefined();
  });
  it.each([
    'smon-mgr-20261009-102817-117', // tool output quotes another pane's "Do you want to proceed?"
    'smon-mgr-20261009-102846-828', // ⎿ ● Bash(…) quoted inside a finished call's output
    'smon-mgr-a-approval-20261009-113705-920', // finished `glpkg publish` header, report table
  ])('%s: finished ● Bash(…) header (⎿ result follows) is not a pending request', (name) => {
    expect(detectPermissionRequest(esc(name), 'claude')).toBeNull();
  });
  it.each([
    ['keeper-mgr-arch-20261009-070203-152', 'imessenger send keeper-mgr "[COMPLETE] b1d0574'],
    ['smon-mgr-approval-20261009-071534-489', 'imessenger send smon-mgr "[COMPLETE] smon-approval WIP 커밋'],
  ])('%s: 한글 word-wrapped body is complete', (name, head) => {
    const r = extractBashHeader(esc(name))!;
    expect(r.source).toBe('body');
    expect(r.truncated).toBe(false);
    expect(r.target.startsWith(head)).toBe(true);
  });
  it('live 2.1.295: 한글 command, elided header + wrapped body → consistent, not truncated', () => {
    const r = extractBashHeader(readFileSync(join(FX295, 'korean-wordwrap-pending.txt'), 'utf8'))!;
    expect(r).toMatchObject({ source: 'body', headerPending: true, truncated: false });
    expect(r.target.endsWith('2 files, +6/-4." --no-wait')).toBe(true);
  });
});

describe('2.6.3 truncation false positives (synthetic, from the escalation shapes)', () => {
  const SEP = '╌'.repeat(60);
  const dialog = (cmd: string[]) => [
    '─'.repeat(60), ' Bash command', ' Run it', SEP, ...cmd.map((l) => ` │ ${l}`), SEP,
    ' This command requires approval', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel · Tab to amend',
  ];

  it('a pending header QUOTED in tool output (indented) is not the dialog\'s header', () => {
    const screen = [
      '● Bash(sed -n 1,20p ~/.ist/smon/escalations/x.txt)',
      '  ⎿  [smon] ESCALATION x',
      '     ● Bash(rm -rf build && npm run build)',
      '       ⎿  Waiting…',
      '',
      '● Bash(imessenger approve smon-mgr-a-sbot; sleep 3)',
      '  ⎿  Waiting…',
      '',
      ...dialog(['imessenger approve smon-mgr-a-sbot; sleep 3']),
    ].join('\n');
    const r = extractBashHeader(screen)!;
    expect(r.pendingCount).toBe(1);
    expect(r).toMatchObject({ source: 'body', truncated: false, target: 'imessenger approve smon-mgr-a-sbot; sleep 3' });
  });

  it('header elided mid-text ("…" not at the end) is compared only up to the "…"', () => {
    const screen = [
      '● Bash(python3 - <<\'EOF\'',
      '      import re…)',
      '  ⎿  Waiting…',
      '',
      ...dialog(["python3 - <<'EOF'", 'import re', 'print(re.sub("a", "b", "aaa"))', 'EOF']),
    ].join('\n');
    expect(extractBashHeader(screen)!.truncated).toBe(false);
  });

  it('display width: a full-width 한글 line wrapped mid-token is joined (no spurious newline)', () => {
    // pane 60 cols; " │ " gutter → 57 content cols. "echo " + 26×'가' = 57 display cols.
    const screen = dialog([`echo ${'가'.repeat(26)}`, '나나나 && ls']).join('\n');
    const r = extractBashHeader(screen)!;
    expect(r.target).toBe(`echo ${'가'.repeat(26)}나나나 && ls`);
  });

  it('display width: a short 한글 line still ends on a real newline', () => {
    const r = extractBashHeader(dialog(['echo 가나다', 'rm -rf x']).join('\n'))!;
    expect(r.target).toBe('echo 가나다\nrm -rf x');
  });
});

// 2026-10-10: smon captures the pane with `-S -50`; Claude Code v2.1.296 leaves
// stale `● Bash(…) / ⎿ Waiting…` redraw artifacts of EARLIER calls in that
// scrollback. The first pending header then disagreed with the dialog body and
// whole commands were flagged truncated (40 of 69 bash escalations).
// Fixtures: smon-approval src/__tests__/fixtures/escalations-1010 (dialog part).
describe('stale pending header in scrollback (v2.1.296, escalations-1010)', () => {
  const FX1010 = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'escalations-1010');
  const dialogOf = (name: string) => {
    const lines = readFileSync(join(FX1010, name), 'utf8').split('\n');
    const si = lines.findIndex((l) => /^─+ screen: /.test(l));
    const ei = lines.findIndex((l, i) => i > si && /^─{10,}$/.test(l));
    return lines.slice(si + 1, ei < 0 ? undefined : ei).join('\n');
  };
  const STALE = [
    '● Bash(R=/tmp/x/scratchpad/trusted-repo; cd $R && claude -p "touch probe" --setting-sources user; ls -la $R/…)',
    '  ⎿  Waiting…',
    '     ▝▜██████▀  Haiku 5.5',
    '',
  ];
  const TAIL = ['', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel · Tab to amend'];
  const SEP = '╌'.repeat(60);

  it('complete dialog frame → not truncated, even though the first pending header is stale', () => {
    const screen = [...STALE, '● Bash(tmux kill-session -t lockdown-probe)', '  ⎿  Waiting…', '', '─'.repeat(60),
      dialogOf('smon-mgr-lockdown-20261010-052626-217.txt'), ...TAIL].join('\n');
    const r = extractBashHeader(screen)!;
    expect(r.target).toBe('tmux kill-session -t lockdown-probe');
    expect(r.source).toBe('body');
    expect(r.truncated).toBe(false);
    const req = detectPermissionRequest(screen)!;
    expect(req.target).toBe('tmux kill-session -t lockdown-probe');
    expect(req.truncated ?? false).toBe(false);
  });

  it('complete frame alone proves completeness (no matching header on screen at all)', () => {
    const screen = [...STALE, '─'.repeat(60), dialogOf('smon-mgr-lockdown-20261010-052626-217.txt'), ...TAIL].join('\n');
    const r = extractBashHeader(screen)!;
    expect(r.truncated).toBe(false);
  });

  it('long multi-line (한글) message in a complete frame → not truncated', () => {
    const screen = [...STALE, '─'.repeat(60), dialogOf('smon-mgr-lockdown-20261010-062215-952.txt'), ...TAIL].join('\n');
    const r = extractBashHeader(screen)!;
    expect(r.source).toBe('body');
    expect(r.target.startsWith('imessenger send smon-mgr "[COMPLETE] smon-mgr-lockdown')).toBe(true);
    expect(r.truncated).toBe(false);
  });

  it('warning note after the closing separator ("Do you want…" ends the dialog) → complete frame', () => {
    const screen = [...STALE, '─'.repeat(60), ' Bash command', ' Diff', SEP, ' cd /r && git diff', SEP,
      ' │ This command changes directory before running a version-control command.', ' │ Approve only if you trust it.',
      ...TAIL].join('\n');
    const r = extractBashHeader(screen)!;
    expect(r.target).toBe('cd /r && git diff');
    expect(r.truncated).toBe(false);
  });

  it('no closing separator → not a complete frame → stale header mismatch keeps truncated', () => {
    const screen = [...STALE, '─'.repeat(60), ' Bash command', ' d', SEP, ' │ tmux kill-session -t x', ...TAIL].join('\n');
    expect(extractBashHeader(screen)!.truncated).toBe(true);
  });

  it('title scrolled off → still truncated', () => {
    const screen = [...STALE, SEP, ' │ tail line of a long heredoc', ' │ EOF', SEP, ' This command requires approval', ...TAIL].join('\n');
    expect(extractBashHeader(screen)!.truncated).toBe(true);
  });

  it('frameless (v2.1.283) layout: consistent when ANY pending header matches the body', () => {
    const body = ['─'.repeat(60), ' Bash command', '   │ git status', '   │ git log -1', '   Show state', ' This command requires approval', ...TAIL];
    const ok = [...STALE, '● Bash(git status', '      git log -1)', '  ⎿  Waiting…', '', ...body].join('\n');
    expect(extractBashHeader(ok)!.truncated).toBe(false);
    const none = [...STALE, ...body].join('\n');
    expect(extractBashHeader(none)!.truncated).toBe(true);
  });
});
