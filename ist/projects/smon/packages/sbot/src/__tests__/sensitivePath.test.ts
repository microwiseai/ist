/**
 * (a) D9 — SAFE no longer opens credentials; node/npx removed from SAFE.
 * Cases from scoped-rules-design §5.1 + 2026-10-01 observations.
 */
import { describe, it, expect } from 'vitest';
import { evaluateSafety, isSafe, SAFE_PATTERNS } from '../safety.js';
import { findSensitivePath, sensitivePathReason } from '../sensitivePath.js';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const H = '/home/u';
const bash = (target: string) => evaluateSafety({ type: 'bash', action: 'execute', target, fullMatch: target } as never);

describe('D9: node / npx are not SAFE any more', () => {
  it('no ^node / ^npx pattern in SAFE_PATTERNS', () => {
    expect(SAFE_PATTERNS.some((p) => /^\^node|^\^npx/.test(p.source))).toBe(false);
  });
  it.each(['node scripts/build.js', 'node -e "require(\'fs\').rmSync(\'x\')"', 'npx vitest run', 'npx some-random-pkg'])(
    '%s → escalate (needs a scoped allow rule)',
    (cmd) => { expect(bash(cmd).decision).toBe('escalate'); },
  );
});

describe('D9: SAFE match with a sensitive path operand → escalate', () => {
  it.each([
    'cat ~/.npmrc',
    'cat ~/.ssh/id_ed25519',
    'cat < ~/.npmrc',
    'cat $HOME/.netrc',
    'cat ~/.ss*/id_rsa',
    'ls ~/.aws/',
    'cat ~/.config/gh/hosts.yml',
    'cat ~/.ist/identity-token.json',
    'jq . ~/.ist/smon/auth/session.json',
    'cat certs/server.key',
  ])('%s', (cmd) => {
    const r = bash(cmd);
    expect(r.decision).toBe('escalate');
    expect(r.reason).toMatch(/^Sensitive path operand: /);
  });

  it.each([
    'grep -r token src/',             // search term, not a path
    'cat src/cli/tokenPreflight.ts',  // code file named token*
    'echo ~/.npmrc',                  // data only
    'ls -la src/',
    'git log --oneline -3',
  ])('%s stays SAFE', (cmd) => {
    expect(bash(cmd).decision).toBe('approve');
    expect(isSafe(cmd)).toBe(true);
  });

  it('Read tool on a credential file → escalate (was "Read-only operation" approve)', () => {
    const r = evaluateSafety({ type: 'read', action: 'read', target: `${H}/.npmrc`, fullMatch: '' } as never);
    expect(r.decision).toBe('escalate');
    expect(r.reason).toMatch(/Sensitive path/);
  });
});

describe('sensitivePathReason / findSensitivePath units', () => {
  it('home expansion and components', () => {
    expect(sensitivePathReason('~/.npmrc', H)).toMatch(/secret file .npmrc/);
    expect(sensitivePathReason('${HOME}/.ssh/config', H)).toMatch(/secret dir .ssh/);
    expect(sensitivePathReason('/home/u/.ist/credentials.json', H)).toMatch(/IST credential/);
    expect(sensitivePathReason('/etc/shadow', H)).toMatch(/system secret/);
    expect(sensitivePathReason('/etc/hosts', H)).toBeNull();
    expect(sensitivePathReason('src/index.ts', H)).toBeNull();
  });
  it('nested $( ) code is inspected, heredoc bodies are not', () => {
    expect(findSensitivePath('echo $(cat ~/.npmrc)', H)).toMatch(/.npmrc/);
    expect(findSensitivePath('cat > notes.md <<EOF\nsee ~/.npmrc\nEOF', H)).toBeNull();
  });
  it('sed script / awk program are not operands', () => {
    expect(findSensitivePath("sed -i 's/.env/.env.local/' src/config.ts", H)).toBeNull();
    expect(findSensitivePath("awk '/token/ {print}' src/a.ts", H)).toBeNull();
  });
});

describe('glob component vs dot-names (bash dotglob off)', () => {
  // Real case: ~/.ist/smon/escalations/smon-mgr-a-core-20261009-080825-481.txt
  // was escalated as "secret dir .ssh/ (*/.claude/settings*.json)".
  const REAL = `python3 -I -c "
import json,os
for p in ['~/.claude/settings.json','~/.claude/settings.local.json']:
  p=os.path.expanduser(p)
  if os.path.exists(p):
    d=json.load(open(p)); print(p, json.dumps(d.get('permissions',{}))[:600])
"; find /home/crimson/manager24/workspace-center/integrated-session-tools/projects/smon -maxdepth 4 -path '*/.claude/settings*.json' -not -path '*/node_modules/*' | while read f; do echo "$f"; python3 -I -c "import json,sys;print(json.dumps(json.load(open(sys.argv[1])).get('permissions',{}))[:400])" "$f"; done; ps -eo args | grep -E "^claude|/claude " | grep -o -- "--allowedTools[^-]*\\|--permission-mode [a-zA-Z]*\\|--dangerously[a-z-]*" | sort | uniq -c | head; grep -n "allowedTools" ~/.ist/profiles/tda-worker.md | head -3`;

  it('real escalation command: no sensitive path', () => {
    expect(findSensitivePath(REAL, H)).toBeNull();
  });
  it('a leading * / ? component does not match .ssh / .aws / .npmrc', () => {
    expect(sensitivePathReason('*/.claude/settings*.json', H)).toBeNull();
    expect(sensitivePathReason('~/*/config', H)).toBeNull();
    expect(sensitivePathReason('~/?ssh/id_rsa', H)).toBeNull();
    expect(sensitivePathReason('~/*rc', H)).toBeNull();
  });
  it('find -name/-path patterns match dot-names (find has no dotglob rule)', () => {
    expect(findSensitivePath("find . -name '*rc' -exec cat {} \\;", H)).toMatch(/secret file .npmrc/);
    expect(findSensitivePath("find ~ -iname '*sh' -type d", H)).toMatch(/secret dir .ssh/);
    expect(findSensitivePath("find . -path '*/*-credentials' -print", H)).toMatch(/secret file .git-credentials/);
    expect(findSensitivePath("find . -name '*env*' | xargs cat", H)).toMatch(/env file/);
    // same pattern as a plain shell glob operand: bash would not expand to .npmrc
    expect(findSensitivePath('cat ~/*rc', H)).toBeNull();
  });
  it('find: leading */ and pure-wildcard patterns do not name a secret', () => {
    expect(findSensitivePath("find . -path '*/.claude/settings*.json'", H)).toBeNull();
    expect(findSensitivePath("find . -not -path '*/node_modules/*' -name '*.ts'", H)).toBeNull();
    expect(findSensitivePath("find src -name '*'", H)).toBeNull();
  });
  it('dot-leading globs still match dot-names', () => {
    expect(sensitivePathReason('~/.ss*/id_rsa', H)).toMatch(/secret dir .ssh/);
    // 2.6.6: `.*` no longer names a secret dir by itself; the file name still does.
    expect(sensitivePathReason('~/.*/credentials', H)).toMatch(/credential-like file credentials/);
    expect(sensitivePathReason('~/.*rc', H)).toMatch(/secret file .npmrc/);
    expect(sensitivePathReason('~/.a?s/credentials', H)).toMatch(/secret dir .aws/);
  });
});

/**
 * 2.6.3 principle: a wildcard is sensitive only when it POINTS at a secret
 * (its literal text names it, or it sits under a literally-named secret dir),
 * not because it COULD match one.
 */
describe('2.6.3: wildcards that could match but do not point at a secret', () => {
  it('~/.ist globs without a credential word in their literal text', () => {
    expect(sensitivePathReason('~/.ist/smon/escalations/*', H)).toBeNull();
    expect(sensitivePathReason('~/.ist/sessions/*.json', H)).toBeNull();
    expect(sensitivePathReason('~/.ist/*', H)).toBeNull();
    expect(sensitivePathReason('~/.ist/*/*.json', H)).toBeNull();
    expect(sensitivePathReason('~/.config/*', H)).toBeNull();
    expect(sensitivePathReason('~/.config/*/hosts.yml', H)).toBeNull();
  });
  it('literal-bearing globs and literal secret dirs are still caught', () => {
    expect(sensitivePathReason('~/.ist/cred*', H)).toMatch(/IST credential/);
    expect(sensitivePathReason('~/.ist/*/tok*.json', H)).toMatch(/IST credential/);
    expect(sensitivePathReason('~/.ist/smon/au*', H)).toMatch(/IST credential/);
    expect(sensitivePathReason('~/.ist/smon/auth/*', H)).toMatch(/IST credential/);
    expect(sensitivePathReason('~/.ist/*token*', H)).toMatch(/IST credential/);
    expect(sensitivePathReason('~/.config/g?/hosts.yml', H)).toMatch(/\.config\/gh/);
    expect(sensitivePathReason('~/.ssh/*', H)).toMatch(/secret dir .ssh/);
    expect(sensitivePathReason('~/.aws/*', H)).toMatch(/secret dir .aws/);
    expect(sensitivePathReason('~/.docker/*', H)).toMatch(/docker\/config.json/);
    expect(sensitivePathReason('~/*/.npmrc', H)).toMatch(/secret file .npmrc/);
    expect(findSensitivePath("find ~ -path '*/.ssh/*' -type f", H)).toMatch(/secret dir .ssh/);
    // 2.6.2 behaviour kept: find fnmatch '*rc' → .npmrc
    expect(findSensitivePath("find . -name '*rc' -exec cat {} \\;", H)).toMatch(/secret file .npmrc/);
  });
});

/**
 * Real escalations from ~/.ist/smon/audit/audit-2026-10-09.jsonl ('sensitive-path'
 * reason). Each fixture carries the original reason (`was`) and the expected
 * verdict now (`expect`: null = not sensitive, else the reason prefix).
 */
describe('2.6.3: real sensitive-path escalations (audit 2026-10-09)', () => {
  const fixtures: Array<{ source: string; was: string; expect: string | null; cmd: string }> = JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'sensitive-path-1009.json'), 'utf-8'),
  );
  it('has ≥10 representative cases incl. true positives', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(10);
    expect(fixtures.some((f) => f.expect !== null)).toBe(true);
  });
  it.each(fixtures.map((f) => [f.was, f] as const))('%s', (_was, f) => {
    const got = findSensitivePath(f.cmd, '/home/crimson');
    if (f.expect === null) expect(got).toBeNull();
    else expect(got?.startsWith(f.expect)).toBe(true);
  });
});
