/**
 * 2.6.11 security hotfix — wrapper bypass of Tier D SAFE / built-in DENY.
 * `env -C <dir>` was read as program `<dir>` (value option not known), so
 * `env -C /x rm -rf ~` escaped DENY and `env …` matched SAFE `^(env|printenv)`.
 */
import { describe, it, expect } from 'vitest';
import { evaluateSafety, isSafe } from '../safety.js';
import { findDangerousCommand, isUndeterminable } from '../bashDanger.js';
import { effectiveWords, unwrapWords } from '../shellWords.js';

const bash = (target: string) => evaluateSafety({ type: 'bash', action: 'execute', target, fullMatch: target } as never);
const W = (s: string) => s.split(' ');

describe('env options: value options are consumed', () => {
  it.each([
    ['env -C /x glpkg publish', 'glpkg'],
    ['env --chdir /x glpkg publish', 'glpkg'],
    ['env --chdir=/x glpkg publish', 'glpkg'],
    ['env -C/x glpkg publish', 'glpkg'],
    ['env -u TMUX npm test', 'npm'],
    ['env --unset TMUX npm test', 'npm'],
    ['env -iC /x FOO=1 rm -rf ~', 'rm'],
    ['env -i -0 -v - FOO=1 -- git push', 'git'],
    ['/usr/bin/env -C /x nice -n 5 rm -rf ~', 'rm'],
  ])('%j → program %s', (cmd, prog) => {
    const u = unwrapWords(W(cmd));
    expect(u.error).toBeUndefined();
    expect(u.words[0]).toBe(prog);
    expect(effectiveWords(W(cmd))[0]).toBe(prog);
  });

  it('-S / unknown env options → error (cannot judge)', () => {
    expect(unwrapWords(W('env -S x')).error).toBe('env option -S');
    expect(unwrapWords(W('env --split-string=x y')).error).toBe('env option --split-string=x');
    expect(unwrapWords(W('env -X glpkg publish')).error).toBe('env option -X');
  });
});

describe('wrapped real danger → DENY', () => {
  it.each([
    ['env -C /x rm -rf ~', 'rm -r ~'],
    ['env --chdir=/x rm -rf ~', 'rm -r ~'],
    ['env -C /x sudo ls', 'sudo'],
    ['env -C /x git push --force', 'git push --force'],
    ['env -u A -C /x bash -c "rm -rf ~"', 'rm -r ~'],
    // real danger outranks undeterminable
    ['env -X rm -rf ~', 'rm -r ~'],
    ['find . -exec rm -rf ~ \\;', 'rm -r ~'],
  ])('%j → reject %s', (cmd, label) => {
    expect(findDangerousCommand(cmd)).toBe(label);
    expect(bash(cmd).decision).toBe('reject');
  });
});

describe('cannot judge → undeterminable (escalate; Tier D humanOnly)', () => {
  it.each([
    'env -S "glpkg publish"',
    'env --split-string="rm -rf ~"',
    'env -X glpkg publish',
    'find . -name "*.ts" -exec glpkg publish \\;',
    'find . -execdir sh x.sh \\;',
    'find . -ok cat {} \\;',
    'find . -okdir true \\;',
  ])('%j', (cmd) => {
    expect(isUndeterminable(findDangerousCommand(cmd))).toBe(true);
    const r = bash(cmd);
    expect(r.decision).toBe('escalate');
    expect(r.reason).toMatch(/^Undeterminable command: /);
  });
});

describe('SAFE no longer approves wrapped / executing forms', () => {
  it.each([
    'env -C /x glpkg publish',
    'env -C /x rm -rf ./build',
    'env FOO=1 npm test',
    'env -u TMUX node x.js',
    'printenv HOME',
    'find . -name "*.log" -delete',
    'find . -fprint /tmp/out',
    'find . -fprintf out %p',
    'find . -fls out',
    'rg --pre ./x.sh foo',
    'rg -n --pre=./x.sh foo',
    'sort --compress-program=./x.sh f',
    'git fetch --upload-pack=./x.sh origin',
    'git ls-remote -u ./x.sh origin',
  ])('%j → not approve', (cmd) => {
    expect(bash(cmd).decision).not.toBe('approve');
    expect(isSafe(cmd)).toBe(false);
  });

  it.each([
    'env',
    'printenv',
    'find . -name "*.ts"',
    'find src -type f -print',
    'rg -n foo src',
    'rg --pretty foo',
    'sort -u f',
    'git fetch origin',
    'git ls-remote origin',
  ])('%j → still approve', (cmd) => {
    expect(bash(cmd).decision).toBe('approve');
  });
});
