/**
 * QA 2026-10-02 (NO-GO) regressions for the D9/D10 rewrite.
 *   HIGH — redirects written without whitespace were glued into one word and
 *          escaped the write (D10) and sensitive-path (D9) checks.
 */
import { describe, it, expect } from 'vitest';
import { evaluateSafety } from '../safety.js';
import { findDangerousCommand, isUndeterminable } from '../bashDanger.js';
import { findSensitivePath } from '../sensitivePath.js';
import { parseShell, redirectTargets } from '../shellWords.js';

const H = '/home/u';
const bash = (target: string) => evaluateSafety({ type: 'bash', action: 'execute', target, fullMatch: target } as never);

describe('QA HIGH: unspaced redirects are separate tokens', () => {
  it.each([
    ['x>/etc/crontab', ['x', '>/etc/crontab']],
    ['printf x>/dev/sdb', ['printf', 'x', '>/dev/sdb']],
    ['cat -n<.env', ['cat', '-n', '<.env']],
    ['head -c999<.env', ['head', '-c999', '<.env']],
    ['echo x>>/etc/hosts', ['echo', 'x', '>>/etc/hosts']],
    ['cmd x&>/etc/out', ['cmd', 'x', '&>/etc/out']],
    ['cat a<in>out', ['cat', 'a', '<in', '>out']],
  ])('%s → %j', (cmd, words) => {
    expect(parseShell(cmd).commands[0].words).toEqual(words);
  });

  it.each([
    ['cmd 2>&1', ['cmd', '2>&1']],
    ['cmd 2>/dev/null', ['cmd', '2>/dev/null']],
    ['cmd &>log', ['cmd', '&>log']],
    ['cmd >|f', ['cmd', '>|f']],
    ["echo 'a>b' \"c<d\"", ['echo', 'a>b', 'c<d']], // quoted: data, not split
    ['echo a\\>b', ['echo', 'a>b']], // escaped
  ])('kept intact: %s → %j', (cmd, words) => {
    expect(parseShell(cmd).commands[0].words).toEqual(words);
  });

  it('here-string is data, not a redirect target', () => {
    expect(redirectTargets(parseShell('cat <<< .env').commands[0].words)).toEqual([]);
    expect(redirectTargets(parseShell('cat<<<.env').commands[0].words)).toEqual([]);
    expect(findSensitivePath('cat <<< .env', H)).toBeNull();
  });

  it.each(['x>/etc/crontab', 'echo x>/etc/crontab', 'printf x>/dev/sdb', 'echo x>/dev/sda', 'echo x>>/etc/hosts'])(
    'D10 write check applies: %s → DENY', (cmd) => {
      expect(findDangerousCommand(cmd)).not.toBeNull();
      expect(bash(cmd).decision).toBe('reject');
    });

  it.each(['cat -n<.env', 'head -c999<.env', 'cat<~/.npmrc', '<.env cat', 'wc -l<~/.ssh/id_ed25519', 'echo x>~/.npmrc'])(
    'D9 sensitive check applies: %s → escalate', (cmd) => {
      expect(findSensitivePath(cmd, H)).not.toBeNull();
      expect(bash(cmd).decision).not.toBe('approve');
    });

  it.each(['echo a>b', 'ls 2>/dev/null', 'git status 2>&1', 'cat src/a.ts>out.txt'])('no FP: %s not DENY', (cmd) => {
    expect(findDangerousCommand(cmd)).toBeNull();
  });
});

describe('QA MED1: D9 looks at parent dirs and option-value paths', () => {
  it.each([
    'cat secrets/prod.yaml',
    'cat config/secret-store/db.json',
    'head deploy/credentials/aws.ini',
    'cat ~/.docker/config.json',
    'cat ~/.kube/config',
    'cp /home/u/.kube/config /tmp/k',
    'grep -f ~/.npmrc src/',
    'sed -f ~/.aws/script.sed data.txt',
    'grep --file=~/.npmrc src/',
    'grep -f~/.npmrc src/',
    'awk -f ~/.ssh/config x.txt',
    'grep --file ~/.netrc -r .',
  ])('%s → sensitive', (cmd) => {
    expect(findSensitivePath(cmd, H)).not.toBeNull();
  });

  it.each([
    'cat src/secrets/index.ts',       // code inside a secrets/ dir
    'cat docs/credentials/README.md',  // docs
    'cat ~/.docker/daemon.json',
    'cat k8s/config',
    'grep -e token src/',
    'grep -f patterns.txt src/',
    'grep --regexp=password src/',
  ])('no FP: %s', (cmd) => {
    expect(findSensitivePath(cmd, H)).toBeNull();
  });

  it('grep -e PAT FILE still checks FILE (MED1)', () => {
    expect(findSensitivePath('grep -e foo ~/.npmrc', H)).not.toBeNull();
    expect(findSensitivePath('grep --regexp=foo ~/.npmrc', H)).not.toBeNull();
  });
});

describe('QA LOW: too deep to judge → undeterminable → human review (not null/safe)', () => {
  const nest = (n: number, inner: string): string => (n === 0 ? inner : `echo $(${nest(n - 1, inner)})`);

  it('nesting within the limit is judged normally', () => {
    expect(findDangerousCommand(nest(5, 'echo hi'))).toBeNull();
    expect(findDangerousCommand(nest(5, 'rm -rf /'))).toBe('rm -r /');
  });

  it('nesting beyond the limit → undeterminable, escalate (not approve, not reject)', () => {
    const cmd = nest(7, 'rm -rf /');
    const label = findDangerousCommand(cmd);
    expect(isUndeterminable(label)).toBe(true);
    const r = bash(cmd);
    expect(r.decision).toBe('escalate');
    expect(r.reason).toMatch(/^Undeterminable command: undeterminable: code nested deeper than 5/);
  });

  it('a real danger elsewhere still wins (DENY is not downgraded)', () => {
    const cmd = `${nest(7, 'echo hi')}; rm -rf ~`;
    expect(findDangerousCommand(cmd)).toBe('rm -r ~');
    expect(bash(cmd).decision).toBe('reject');
  });
});
