import { describe, it, expect } from 'vitest';
import { sensitivePathReason, findSensitivePath } from '../sensitivePath.js';
import { evaluateSafety } from '../safety.js';

const H = '/home/u';

// Real escalation smon-mgr-approval-20261010-105703-981: the JS regex literal
// `/.*/` inside a `npx tsx -e "…"` code argument was read as the path
// component `.*`, which glob-matched `.ssh` → "secret dir .ssh/" → human.
const TSX_CODE = [
  'F=~/.ist/smon/escalations/edu-mgr-r-mcp-20261010-085847-038.txt npx tsx -e "',
  "import { readFileSync } from 'fs'",
  "import { detectPermissionRequest, evaluateSafety } from '@ist/sbot'",
  "import { evaluateTierD } from './src/deterministicGate.ts'",
  "const lines = readFileSync(process.env.F, 'utf-8').split('\\n')",
  'const si = lines.findIndex((l) => /^─+ screen: /.test(l))',
  "const scr = lines.slice(si + 1).join('\\n')",
  'const r = detectPermissionRequest(scr)',
  "console.log(r); console.log(evaluateSafety(r)); console.log(evaluateTierD('s', r, { unparseableRouting: 'policy' }))",
  "console.log(evaluateTierD('s', r, { unparseableRouting: 'policy', autoApproveRules: { match: (t) => /.*/.test(t) ? '.*' : null } }))",
  '"',
].join('\n');

describe('2.6.6: regex literals / nameless globs are not secret paths', () => {
  it('real case: tsx -e code with /.*/ → no sensitive path', () => {
    expect(findSensitivePath(TSX_CODE, H)).toBeNull();
    const s = evaluateSafety({ type: 'bash', action: 'execute', target: TSX_CODE, fullMatch: '', isQuestion: true });
    expect(s.reason ?? '').not.toMatch(/Sensitive path/);
  });

  it('other regex literals in code arguments', () => {
    expect(findSensitivePath(`node -e "console.log(/.+/.test(x), /.?/.exec(y))"`, H)).toBeNull();
    expect(findSensitivePath(`node -e "s.replace(/.*/g, '')"`, H)).toBeNull();
  });

  it('nameless dot-wildcards do not name a dot-secret', () => {
    for (const g of ['.*', '.??*', '*.*', '**', '.*.*']) {
      expect(sensitivePathReason(`/x/${g}/y`, H), g).toBeNull();
      expect(sensitivePathReason(`~/${g}`, H), g).toBeNull();
    }
  });

  it('real secret paths stay detected', () => {
    expect(sensitivePathReason('.ssh/id_rsa', H)).toMatch(/secret dir .ssh/);
    expect(sensitivePathReason('~/.ssh', H)).toMatch(/secret dir .ssh/);
    expect(sensitivePathReason('~/.npmrc', H)).toMatch(/secret file .npmrc/);
    expect(sensitivePathReason('.npmrc', H)).toMatch(/secret file .npmrc/);
    expect(sensitivePathReason('~/.ss*/id_rsa', H)).toMatch(/secret dir .ssh/);
    expect(sensitivePathReason('~/.*rc', H)).toMatch(/secret file .npmrc/);
    expect(sensitivePathReason('~/.*/id_rsa', H)).toMatch(/secret dir .ssh/);
    expect(sensitivePathReason('~/.*/id_*', H)).toMatch(/secret dir .ssh/);
    expect(sensitivePathReason('~/.*/credentials', H)).toMatch(/credential-like/);
    expect(sensitivePathReason('~/.docker/*', H)).toMatch(/docker\/config.json/);
    expect(findSensitivePath('cat ~/.ssh/id_rsa', H)).toMatch(/secret dir .ssh/);
    expect(findSensitivePath(`node -e "require('fs').readFileSync('/home/u/.ssh/id_rsa')"`, H)).toMatch(/secret dir .ssh/);
    expect(findSensitivePath('cat .env', H)).toMatch(/env file/);
  });
});
