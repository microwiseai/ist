import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { extractBashHeader } from '../bashHeader.js';
import { detectDialogTitle } from '../dialogTitle.js';
import { detectPermissionRequest } from '../patterns.js';

// Real screens captured 2026-10-01 from Claude Code v2.1.286 (tmux pane 120x40,
// throwaway haiku session in a scratch dir) — except smon-log-repro-1001.txt,
// reconstructed from the smon-mgr escalation log (target≠screen, DENY applied to
// the previous command) in the same 2.1.286 layout.
const FX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'claude-2.1.286');
const fx = (name: string) => readFileSync(join(FX, name), 'utf8');

/** sbot ≤2.4.0 behaviour: first `Bash(…)` regex match anywhere on screen. */
const legacyFirstMatch = (screen: string) => screen.match(/●?\s*Bash\(([^)]+)\)/i)?.[1].trim();

describe('stale target (smon-mgr 10-01) — real 2.1.286 screens', () => {
  it('★ smon log repro: legacy picks the finished previous command; new code picks the dialog command', () => {
    const s = fx('smon-log-repro-1001.txt');
    expect(legacyFirstMatch(s)).toMatch(/^cd \/home\/crimson\/\.ist\/smon\/backups\//);
    const req = detectPermissionRequest(s)!;
    expect(req.type).toBe('bash');
    expect(req.target).toBe(
      // word-wrap point (as in the real log) kept as a newline — conservative split
      'which smon; smon --version; readlink -f "$(which smon)"; cat ~/.ist/detection-agent.pid; echo; pgrep -af\n"detector-agent|smon.*watch" | head; tmux ls 2>&1 | head -30',
    );
    expect(req.truncated).toBeUndefined();
  });

  it('★ completed Bash above pending Bash: legacy=previous, new=pending', () => {
    const s = fx('stale-bash-above-bash.txt');
    expect(legacyFirstMatch(s)).toBe(`python3 -c "print('alpha-done'`);
    const req = detectPermissionRequest(s)!;
    expect(req.type).toBe('bash');
    expect(req.target).toBe(`python3 -c "print('beta-pending')" && date +%s`);
    expect(req.truncated).toBeUndefined();
  });

  it('short single-line command (no gutter, 1-space indent between ╌ separators)', () => {
    const r = extractBashHeader(fx('single-short.txt'))!;
    expect(r.source).toBe('body');
    expect(r.target).toBe(`python3 -c "print('alpha-done')"`);
    expect(r.truncated).toBe(false);
  });

  it('parallel Bash x2: first dialog = first call, second dialog = second call (legacy stuck on first)', () => {
    expect(detectPermissionRequest(fx('parallel-bash-1.txt'))!.target).toBe(`python3 -c "print('par-one')"`);
    const s2 = fx('parallel-bash-2.txt');
    expect(legacyFirstMatch(s2)).not.toContain('par-two'); // legacy: an earlier, finished command
    const r2 = extractBashHeader(s2)!;
    expect(r2.target).toBe(`python3 -c "print('par-two')" && uname -r`);
    expect(r2.pendingCount).toBe(1);
    expect(r2.truncated).toBe(false);
  });

  it('long word-wrapped command: body is complete; wrap points kept as newlines (conservative split)', () => {
    const r = extractBashHeader(fx('long-wordwrap.txt'))!;
    expect(r.source).toBe('body');
    expect(r.truncated).toBe(false);
    expect(r.target.startsWith(`python3 -c "print('long-one')" && echo aaaa`)).toBe(true);
    expect(r.target.endsWith('&& echo tail-marker-L1')).toBe(true);
    expect(r.target).not.toContain('…');
    // Ambiguous word-wrap vs real newline: split (→ each line judged as its own
    // segment, never merged into a harmless-looking argument).
    expect(r.target.split('\n')).toHaveLength(3);
  });

  it('long token hard-wrapped at pane width is re-joined without a separator', () => {
    const r = extractBashHeader(fx('long-token-hardwrap.txt'))!;
    expect(r.truncated).toBe(false);
    expect(r.target).toContain('integrated-session-tools-projects-smon-3ab705c0');
    expect(r.target).toContain('/scratchpad/cap/work/nonexistent-dir-');
    expect(r.target.endsWith('&& echo path-done')).toBe(true);
  });

  it('★ command taller than the pane (title scrolled off) → truncated=true, never judgeable', () => {
    const s = fx('tall-heredoc-overflow.txt');
    const r = extractBashHeader(s)!;
    expect(r.source).toBe('body-partial');
    expect(r.truncated).toBe(true);
    const req = detectPermissionRequest(s)!;
    expect(req.type).toBe('bash');
    expect(req.truncated).toBe(true);
  });

  it('elided pending header without a usable body → truncated=true', () => {
    const lines = fx('long-wordwrap.txt').split('\n');
    const cut = lines.findIndex((l) => /^\s*Bash command/.test(l));
    const headerOnly = [...lines.slice(0, cut), ' Do you want to proceed?', ' ❯ 1. Yes', ' Esc to cancel'].join('\n');
    const req = detectPermissionRequest(headerOnly)!;
    expect(req.type).toBe('bash');
    expect(req.truncated).toBe(true);
    expect(req.target).not.toContain('…');
  });
});

describe('dialog title decides the request TYPE (smon-mgr 10-01 Read case)', () => {
  it('★ (a) completed Bash above a Read dialog → read, not bash:<previous command>', () => {
    const s = fx('stale-bash-above-read.txt');
    expect(legacyFirstMatch(s)).toBeDefined(); // legacy would report bash
    const req = detectPermissionRequest(s)!;
    expect(req.type).toBe('read');
    expect(req.target).toBe('/etc/hostname');
  });

  it('★ (a′) mixed parallel Bash+Read: Bash dialog first, then Read dialog after Bash completed', () => {
    const r1 = detectPermissionRequest(fx('mixed-bash-read-1.txt'))!;
    expect(r1.type).toBe('bash');
    expect(r1.target).toBe(`python3 -c "print('mix-bash')"`);
    const r2 = detectPermissionRequest(fx('mixed-bash-read-2.txt'))!;
    expect(r2.type).toBe('read');
    expect(r2.target).toBe('/etc/fstab');
  });

  it('★ (b) parallel Read "1 of 2" → "2 of 2": counter parsed, target follows the dialog', () => {
    const d1 = detectDialogTitle(fx('parallel-read-1of2.txt'))!;
    expect(d1).toMatchObject({ title: 'Read file', kind: 'read', counter: { index: 1, total: 2 }, target: '/etc/os-release' });
    const d2 = detectDialogTitle(fx('parallel-read-2of2.txt'))!;
    expect(d2).toMatchObject({ kind: 'read', counter: { index: 2, total: 2 }, target: '/etc/hosts' });
    for (const f of ['parallel-read-1of2.txt', 'parallel-read-2of2.txt']) {
      expect(detectPermissionRequest(fx(f))!.type).toBe('read');
    }
  });

  it('★ completed Bash above an Edit dialog (`● Update(…)` header) → edit', () => {
    const req = detectPermissionRequest(fx('stale-bash-above-edit.txt'))!;
    expect(req.type).toBe('edit');
    expect(req.target).toBe('notes.txt');
  });

  it('Create file dialog → write', () => {
    const req = detectPermissionRequest(fx('write-create.txt'))!;
    expect(req).toMatchObject({ type: 'write', action: 'create', target: 'new.txt' });
  });

  it('"Bash command  1 of 2" title (counter) still parses the bash body', () => {
    const s = fx('parallel-bash-1.txt').replace(/^ Bash command$/m, ' Bash command' + ' '.repeat(100) + '1 of 2');
    const d = detectDialogTitle(s)!;
    expect(d).toMatchObject({ kind: 'bash', counter: { index: 1, total: 2 } });
    const r = extractBashHeader(s)!;
    expect(r.source).toBe('body');
    expect(r.target).toBe(`python3 -c "print('par-one')"`);
  });

  it('unrecognised dialog title never reuses a stale bash header → unknown (escalate)', () => {
    const s = fx('stale-bash-above-read.txt').replace(/^ Read file$/m, ' Frobnicate').replace(/^ Read\(\/etc\/hostname\)$/m, ' https://example.com');
    const req = detectPermissionRequest(s)!;
    expect(req.type).toBe('unknown');
    expect(req.target).toBeUndefined();
  });

  describe('FP 1001 (f): " · from the <X> agent" title suffix', () => {
    it('Bash dialog from a sub-agent → kind bash, source, body still parsed', () => {
      const s = fx('parallel-bash-1.txt').replace(/^ Bash command$/m, ' Bash command · from the Explore agent');
      const d = detectDialogTitle(s)!;
      expect(d).toMatchObject({ title: 'Bash command', kind: 'bash', source: 'Explore' });
      const req = detectPermissionRequest(s)!;
      expect(req.type).toBe('bash');
      expect(req.target).toBe(`python3 -c "print('par-one')"`);
    });

    it('suffix + parallel counter', () => {
      const s = fx('parallel-bash-1.txt').replace(/^ Bash command$/m, ' Bash command · from the general-purpose agent' + ' '.repeat(40) + '1 of 2');
      const d = detectDialogTitle(s)!;
      expect(d).toMatchObject({ kind: 'bash', source: 'general-purpose', counter: { index: 1, total: 2 } });
      expect(extractBashHeader(s)!.source).toBe('body');
    });

    it('Read file from a sub-agent → read (not unknown)', () => {
      const s = fx('stale-bash-above-read.txt').replace(/^ Read file$/m, ' Read file · from the Plan agent');
      expect(s).toContain('Read file · from the Plan agent');
      expect(detectDialogTitle(s)).toMatchObject({ kind: 'read', source: 'Plan' });
      const req = detectPermissionRequest(s)!;
      expect(req.type).toBe('read');
      expect(req.target).toBe('/etc/hostname');
    });

    it('no suffix → no source field', () => {
      expect(detectDialogTitle(fx('parallel-bash-1.txt'))!.source).toBeUndefined();
    });
  });
});

describe('wrap fragments never assemble into an all-allowed command (smon-mgr 10-01)', () => {
  // Pane 120 cols, gutter " │ " → 117 content columns.
  const W = 120;
  const screen = (cmdLines: string[]) => [
    '─'.repeat(W), ' Bash command', ' Run shell command', '╌'.repeat(W),
    ...cmdLines.map((l) => ' │ ' + l), '╌'.repeat(W),
    ' This command requires approval', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel · Tab to amend',
  ].join('\n');
  // Stand-in for an allowlist of read-only commands (what a broad rule set would approve).
  const allowed = (line: string) => /^(echo|ls|cat|find)\b/.test(line.trim());
  const allAllowed = (target: string) => target.split('\n').every(allowed);

  it('★ fragments are never merged/split into a set of lines that are all allowed while the real command is not', () => {
    const a112 = 'a'.repeat(112); // "echo " + 112 = 117 → line exactly full width

    // A) real NEWLINE right at full width, dangerous 2nd line. Joining with ''
    //    would hide `rm` inside an echo argument ("echo aaa…arm -rf ~/x").
    const A = extractBashHeader(screen(['echo ' + a112, 'rm -rf ~/x']))!;
    expect(A.target.split('\n')).toContain('rm -rf ~/x');
    expect(allAllowed(A.target)).toBe(false);

    // B) 'echo aaa…a' + 'ls -la' where the token really is longer than a line
    //    (hard char-wrap): re-joined, so `ls -la` never stands alone.
    const B = extractBashHeader(screen(['echo ' + a112, 'a'.repeat(88) + 'ls -la']))!;
    expect(B.target).toBe('echo ' + 'a'.repeat(200) + 'ls -la');
    expect(B.target).not.toContain('\n');

    // C) full-width line ending a short token, next line ' -la' style: split, and
    //    the orphan fragment ('-la') is not an allowed command.
    const C = extractBashHeader(screen(['echo ' + 'a'.repeat(110) + 'ls', '-la /root']))!;
    expect(C.target.split('\n')).toEqual(['echo ' + 'a'.repeat(110) + 'ls', '-la /root']);
    expect(allAllowed(C.target)).toBe(false);

    // D) word-wrap of a dangerous command whose head looks allowed: the orphan
    //    tail (-delete) stays a separate, non-allowed line.
    const D = extractBashHeader(screen(["find . -name '*.log' " + 'x'.repeat(80), '-delete']))!;
    expect(D.target.split('\n')[1]).toBe('-delete');
    expect(allAllowed(D.target)).toBe(false);

    for (const r of [A, B, C, D]) expect(r.truncated).toBe(false);
  });
});

describe('QA smon-mgr-qa5 regressions', () => {
  const W = 120;
  const tail = [' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel · Tab to amend'];

  it('★ MED1: a short ╌ line in output ABOVE the dialog does not shrink the wrap width', () => {
    const screen = [
      '● Bash(cat notes.md)',
      '  ⎿  ## Section',
      '     ' + '╌'.repeat(20), // short dashed rule inside earlier tool output (old code: width 25)
      '     body',
      '',
      '● Bash(cat aaaa… )',
      '  ⎿  Waiting…',
      '',
      '─'.repeat(W), ' Bash command', ' Run shell command', '╌'.repeat(W),
      ' │ cat ' + 'a'.repeat(40), // real newline after a short line
      ' │ rm -rf ~/x',
      '╌'.repeat(W),
      ' This command requires approval', '', ...tail,
    ].join('\n');
    const r = extractBashHeader(screen)!;
    expect(r.target.split('\n')).toEqual(['cat ' + 'a'.repeat(40), 'rm -rf ~/x']);
    const req = detectPermissionRequest(screen)!;
    expect(req.target).toContain('\nrm -rf ~/x');
  });

  it('★ MED2: Bash title but unparseable body never falls back to a stale ● Read / ● Bash header', () => {
    const screen = [
      '● Read(/tmp/safe.txt)',
      '  ⎿  Read 3 lines',
      '● Bash(ls)',
      '  ⎿  a b',
      '',
      '─'.repeat(W), ' Bash command', ' Run shell command', '╌'.repeat(W),
      ' rm -rf ~/x', // closing ╌ separator missing → body not provable
      ' This command requires approval', '', ...tail,
    ].join('\n');
    const req = detectPermissionRequest(screen)!;
    expect(req.type).toBe('bash');
    expect(req.truncated).toBe(true);
    expect(req.target).toBeUndefined();
  });
});
