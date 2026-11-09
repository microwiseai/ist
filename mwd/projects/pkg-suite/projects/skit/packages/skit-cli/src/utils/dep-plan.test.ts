import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  annotateNewerInRange,
  changeWarnings,
  createGlobalVersionLookup,
  decideDep,
  declineChange,
  formatDepPlan,
  isRiskyChange,
  parseDepsMode,
  planDeps,
  resolveDepsMode,
  satisfiesRange,
  rangePosition,
  type DeclaredDep,
} from './dep-plan.js';

const dep = (name: string, range: string, kind: 'npm' | 'cli' = 'npm'): DeclaredDep => ({
  name,
  range,
  kind,
});

describe('parseDepsMode / resolveDepsMode', () => {
  it('accepts the four modes and rejects others', () => {
    for (const m of ['satisfied', 'missing', 'all', 'none']) expect(parseDepsMode(m)).toBe(m);
    expect(() => parseDepsMode('some')).toThrow(/Invalid --deps 'some'/);
  });

  it('default is satisfied; skipDependencies aliases none; explicit deps wins', () => {
    expect(resolveDepsMode({})).toBe('satisfied');
    expect(resolveDepsMode({ skipDependencies: true })).toBe('none');
    expect(resolveDepsMode({ skipDependencies: true, deps: 'all' })).toBe('all');
    expect(resolveDepsMode({ deps: 'missing' })).toBe('missing');
  });
});

describe('satisfiesRange — D2 policy semantics (no includePrerelease)', () => {
  it('a prerelease satisfies only a range that names a prerelease on the same M.m.p', () => {
    expect(satisfiesRange('0.8.3-dev.1', '^0.8.2')).toBe(false); // was true (D2 violation)
    expect(satisfiesRange('0.4.7-dev.1', '^0.4.7')).toBe(false); // BELOW 0.4.7 — was true
    expect(satisfiesRange('0.4.8-dev.1', '^0.4.8-dev.0')).toBe(true); // range opts in
    expect(satisfiesRange('0.9.0-dev.17', '^0.8.2')).toBe(false);
    expect(satisfiesRange('0.1.9', '^0.1.8')).toBe(true);
  });
  it('latest / * accept any STABLE installed; a prerelease is not "unspecified"; non-semver spec is unverifiable', () => {
    expect(satisfiesRange('1.2.3', 'latest')).toBe(true);
    expect(satisfiesRange('0.0.1-x', '*')).toBe(false);
    expect(satisfiesRange('1.0.0', 'next')).toBeUndefined();
  });
});

describe('rangePosition — prerelease-safe bounds', () => {
  it.each([
    ['0.5.0', '^0.4.0', 'above'],
    ['0.5.0-dev.1', '^0.4.7', 'above'], // above the <0.5.0-0 ceiling
    ['0.9.0-dev.17', '^0.8.2', 'above'],
    ['0.4.3', '^0.4.7', 'below'],
    ['0.4.7-dev.1', '^0.4.7', 'below'], // default-flag ltr/gtr were both ambiguous here
    ['0.4.8-dev.1', '^0.4.7', 'prerelease-inside'], // default-flag gtr AND ltr both true
    ['0.4.8', '^0.4.7', 'in'],
    ['1.5.0', '1.0.0 || 2.0.0', 'gap'],
    ['1.0.0-dev.1', 'latest', 'prerelease-inside'],
  ])('%s vs %s → %s', (v, r, pos) => {
    expect(rangePosition(v, r)).toBe(pos);
  });
  it('unjudgeable → undefined', () => {
    expect(rangePosition('1.0.0', 'next')).toBeUndefined();
    expect(rangePosition('garbage', '^1.0.0')).toBeUndefined();
  });
});

describe('changeWarnings', () => {
  it('0.9.0-dev vs ^0.8.2 => downgrade + prerelease→stable', () => {
    expect(changeWarnings('0.9.0-dev.17', '^0.8.2')).toEqual(['downgrade', 'prerelease-to-stable']);
  });
  it('stable below range => no warning (upgrade)', () => {
    expect(changeWarnings('0.4.0', '^0.5.0')).toEqual([]);
  });
  it('stable above range => downgrade only', () => {
    expect(changeWarnings('2.0.0', '^1.0.0')).toEqual(['downgrade']);
  });
  it('prerelease-aware range does not flag prerelease→stable', () => {
    expect(changeWarnings('0.9.0-dev.17', '^0.9.0-dev.0')).toEqual([]);
  });
});

describe('decideDep — mode matrix', () => {
  const d = dep('@ist/x', '^1.2.0');

  it('absent => install in satisfied/missing/all, skip in none', () => {
    expect(decideDep(d, undefined, 'satisfied').action).toBe('install');
    expect(decideDep(d, undefined, 'missing').action).toBe('install');
    expect(decideDep(d, undefined, 'all').action).toBe('install');
    expect(decideDep(d, undefined, 'none').action).toBe('skip');
  });

  it('installed in range => keep (satisfied, missing), change (all), skip (none)', () => {
    expect(decideDep(d, '1.3.0', 'satisfied')).toMatchObject({ action: 'keep', reason: 'keep (satisfies)' });
    expect(decideDep(d, '1.3.0', 'missing').action).toBe('keep');
    expect(decideDep(d, '1.3.0', 'all')).toMatchObject({ action: 'change' });
    expect(decideDep(d, '1.3.0', 'all').warnings).toBeUndefined();
    expect(decideDep(d, '1.3.0', 'none')).toMatchObject({ action: 'skip', reason: 'skip (--deps none)' });
  });

  it('installed out of range => change (satisfied), keep (missing)', () => {
    const s = decideDep(d, '1.0.0', 'satisfied');
    expect(s).toMatchObject({ action: 'change', installed: '1.0.0' });
    expect(s.warnings).toBeUndefined(); // upgrade, not risky
    expect(decideDep(d, '1.0.0', 'missing')).toMatchObject({
      action: 'keep',
      reason: 'keep (out of range, --deps missing)',
    });
  });

  it('D10 ② prerelease above range: 0.9.0-dev vs ^0.8.2 => satisfied=keep (aboveRange), missing=keep, all=change (risky)', () => {
    const sesh = dep('@ist/sesh', '^0.8.2');
    const sat = decideDep(sesh, '0.9.0-dev.17', 'satisfied');
    expect(sat).toMatchObject({ action: 'keep', aboveRange: true });
    expect(sat.reason).toContain('no downgrade');
    expect(isRiskyChange(sat)).toBe(false);
    expect(decideDep(sesh, '0.9.0-dev.17', 'missing').action).toBe('keep');
    const all = decideDep(sesh, '0.9.0-dev.17', 'all');
    expect(all.action).toBe('change');
    expect(all.warnings).toEqual(['downgrade', 'prerelease-to-stable']);
    expect(isRiskyChange(all)).toBe(true);
  });

  it('D10 ② rules: (a) satisfies -> keep, (b) above -> keep no-downgrade, (c) missing/lower -> install/change', () => {
    const gn = dep('@ist/git-nested', '^0.4.6');
    expect(decideDep(gn, '0.4.9', 'satisfied')).toMatchObject({ action: 'keep', reason: 'keep (satisfies)' });
    expect(decideDep(gn, '0.4.9', 'satisfied').aboveRange).toBeUndefined();
    expect(decideDep(gn, '0.5.0', 'satisfied')).toMatchObject({ action: 'keep', aboveRange: true, installed: '0.5.0' });
    expect(decideDep(gn, undefined, 'satisfied').action).toBe('install');
    const lower = decideDep(gn, '0.4.1', 'satisfied');
    expect(lower.action).toBe('change');
    expect(lower.aboveRange).toBeUndefined();
    expect(lower.warnings).toBeUndefined();
  });

  it('D10 ② regression (git-nested): never downgrade under the default mode', () => {
    const gn = (range: string) => dep('@ist/git-nested', range, 'cli');
    // 0.5.0 installed + kit range ^0.4.0 → NOT downgraded (kept + warned)
    expect(decideDep(gn('^0.4.0'), '0.5.0', 'satisfied')).toMatchObject({
      action: 'keep',
      aboveRange: true,
      installed: '0.5.0',
    });
    // 0.4.3 installed + ^0.4.7 → upgraded
    const up = decideDep(gn('^0.4.7'), '0.4.3', 'satisfied');
    expect(up).toMatchObject({ action: 'change', installed: '0.4.3' });
    expect(up.warnings).toBeUndefined();
    // absent → installed
    expect(decideDep(gn('^0.4.7'), undefined, 'satisfied').action).toBe('install');
  });

  it('D10 prerelease installed cases (D2 judgement, still no downgrade)', () => {
    const gn = (range: string) => dep('@ist/git-nested', range, 'cli');
    // prerelease inside the core range, range does not opt in → keep + prereleaseKept
    // (replacing it with npm's pick for ^0.4.7 could be a downgrade, e.g. 0.4.7)
    const p = decideDep(gn('^0.4.7'), '0.4.8-dev.1', 'satisfied');
    expect(p).toMatchObject({ action: 'keep', prereleaseKept: true });
    expect(p.aboveRange).toBeUndefined();
    // prerelease BELOW the range (0.4.7-dev.1 < 0.4.7) → upgrade (was wrongly "satisfies")
    const below = decideDep(gn('^0.4.7'), '0.4.7-dev.1', 'satisfied');
    expect(below.action).toBe('change');
    expect(below.warnings).toEqual(['prerelease-to-stable']);
    // prerelease ABOVE the range → keep (no downgrade)
    expect(decideDep(gn('^0.4.7'), '0.5.0-dev.1', 'satisfied')).toMatchObject({ action: 'keep', aboveRange: true });
    // range that opts into the prerelease → satisfies
    expect(decideDep(gn('^0.4.8-dev.0'), '0.4.8-dev.1', 'satisfied')).toMatchObject({
      action: 'keep',
      reason: 'keep (satisfies)',
    });
    // explicit downgrade/replace stays possible via --deps all (risky → confirm prompt)
    const all = decideDep(gn('^0.4.0'), '0.5.0', 'all');
    expect(all).toMatchObject({ action: 'change', warnings: ['downgrade'] });
  });

  it('--skip-dep wins over every mode (by npm name or CLI alias)', () => {
    const skip = new Set(['@ist/x']);
    for (const mode of ['satisfied', 'missing', 'all'] as const) {
      expect(decideDep(d, undefined, mode, skip)).toMatchObject({ action: 'skip', reason: 'skip (--skip-dep)' });
    }
    const cli: DeclaredDep = { ...dep('@ist/logsession', 'latest', 'cli'), aliases: ['ilogsession'] };
    expect(decideDep(cli, '1.0.0', 'all', new Set(['ilogsession'])).action).toBe('skip');
  });

  it('non-semver spec under satisfied => change (cannot verify)', () => {
    expect(decideDep(dep('a', 'next'), '1.0.0', 'satisfied').action).toBe('change');
  });

  it('declineChange turns a risky change into skip keeping the installed version', () => {
    const e = declineChange(decideDep(dep('@ist/sesh', '^0.8.2'), '0.9.0-dev.17', 'satisfied'));
    expect(e).toMatchObject({ action: 'skip', installed: '0.9.0-dev.17' });
    expect(e.reason).toContain('declined');
  });
});

describe('planDeps', () => {
  it('none skips everything but still reports the installed version', () => {
    const plan = planDeps([dep('a', '1.0.0'), dep('b', '^2.0.0')], {
      mode: 'none',
      lookup: (n) => (n === 'a' ? '1.0.0' : undefined),
    });
    expect(plan.map((e) => e.action)).toEqual(['skip', 'skip']);
    expect(plan[0].installed).toBe('1.0.0');
    expect(plan[1].installed).toBeUndefined();
  });

  it('a throwing lookup reads as absent (=> install)', () => {
    const plan = planDeps([dep('a', '^1.0.0')], {
      mode: 'satisfied',
      lookup: () => {
        throw new Error('boom');
      },
    });
    expect(plan[0].action).toBe('install');
  });
});

describe('annotateNewerInRange', () => {
  it('marks keep entries with a newer in-range version; ignores errors and others', async () => {
    const plan = planDeps(
      [dep('a', '^0.1.8'), dep('b', '^1.0.0'), dep('c', '^2.0.0'), dep('d', '^3.0.0')],
      { mode: 'satisfied', lookup: (n) => ({ a: '0.1.8', b: '1.0.0', c: '2.0.0' })[n] }
    );
    const out = await annotateNewerInRange(plan, async (name) => {
      if (name === 'a') return '0.1.9';
      if (name === 'b') return '1.0.0';
      throw new Error('offline');
    });
    expect(out.find((e) => e.name === 'a')?.newerInRange).toBe('0.1.9');
    expect(out.find((e) => e.name === 'b')?.newerInRange).toBeUndefined();
    expect(out.find((e) => e.name === 'c')?.newerInRange).toBeUndefined();
    expect(out.find((e) => e.name === 'd')?.action).toBe('install');
  });
});

describe('formatDepPlan', () => {
  it('renders marks, newer-in-range, ⚠ and a hint per risky change', () => {
    const plan = planDeps(
      [dep('@ist/tda', '^0.1.8'), dep('@ist/sesh', '^0.8.2'), dep('@ist/loggable-cli', '^0.1.17'), dep('@ist/messenger-cli', '^0.5.0')],
      {
        mode: 'all',
        skipDeps: ['@ist/messenger-cli'],
        lookup: (n) => ({ '@ist/tda': '0.1.9', '@ist/sesh': '0.9.0-dev.17', '@ist/messenger-cli': '0.4.0' })[n],
      }
    );
    plan[0] = { ...decideDep(dep('@ist/tda', '^0.1.8'), '0.1.9', 'satisfied'), newerInRange: '0.1.10' };
    plan[2] = decideDep(dep('@ist/loggable-cli', '^0.1.17'), undefined, 'all');
    const text = formatDepPlan(plan, 'all').join('\n');
    expect(text).toContain('global deps (mode: all):');
    expect(text).toMatch(/= @ist\/tda\s+0\.1\.9\s+\^0\.1\.8\s+keep \(satisfies\) \(newer in range: 0\.1\.10 — use --deps all\)/);
    expect(text).toMatch(/~ @ist\/sesh\s+0\.9\.0-dev\.17\s+\^0\.8\.2\s+CHANGE .*⚠ downgrade, prerelease → stable/);
    expect(text).toMatch(/\+ @ist\/loggable-cli\s+\(absent\)\s+\^0\.1\.17\s+install/);
    expect(text).toMatch(/- @ist\/messenger-cli\s+0\.4\.0\s+\^0\.5\.0\s+skip \(--skip-dep\)/);
    expect(text).toContain('use --deps missing or --skip-dep @ist/sesh to keep it');
  });

  it('empty plan renders nothing', () => {
    expect(formatDepPlan([], 'all')).toEqual([]);
  });
});

describe('createGlobalVersionLookup', () => {
  it('reads <root>/<name>/package.json; absent => undefined', () => {
    const root = mkdtempSync(join(tmpdir(), 'skit-npmroot-'));
    try {
      mkdirSync(join(root, '@ist', 'sesh'), { recursive: true });
      writeFileSync(join(root, '@ist', 'sesh', 'package.json'), JSON.stringify({ version: '0.9.0-dev.1' }));
      const lookup = createGlobalVersionLookup(root);
      expect(lookup('@ist/sesh')).toBe('0.9.0-dev.1');
      expect(lookup('@ist/nope')).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('null root => everything absent', () => {
    expect(createGlobalVersionLookup(null)('anything')).toBeUndefined();
  });
});
