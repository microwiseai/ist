/**
 * deps-control (0.1.44): installSkit honors --deps / --skip-dep for BOTH
 * dependencies.npm and components.clis, returns depPlan, asks confirmChange for
 * risky changes, and dry-run on a remote kit fetches it to staging to plan.
 *
 * execSync is mocked (records commands, succeeds) and the installed-registry
 * writes are stubbed so nothing touches the real global npm root or ~/.ist.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tar from 'tar';

const commands: string[] = [];

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execSync: vi.fn((command: string) => {
      commands.push(command);
      if (command === 'npm root -g') throw new Error('no npm in test');
      return '';
    }),
  };
});

vi.mock('../utils/installed-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/installed-registry.js')>();
  return {
    ...actual,
    getInstalledKit: vi.fn(async () => null),
    // hermetic: never read the real ~/.ist/installed-kits.json
    readRegistry: vi.fn(async () => ({})),
    registerInstalledKit: vi.fn(async () => undefined),
    cleanPreviousInstall: vi.fn(async () => undefined),
  };
});

const { installSkit, collectDeclaredDeps } = await import('../lib.js');
const { resolveCliDepsMode, collectSkipDep } = await import('../commands/install.js');

const MANIFEST = {
  name: '@test/deps-kit',
  version: '1.0.0',
  type: 'skit',
  // TEMP(D5): explicit --source gitlab routes deps gitlab-direct, so the scope
  // needs a known group registry (explicit url = no group-id network lookup).
  registry: { '@ist': { group: 'microwiseai', url: 'https://gitlab.test/api/v4/groups/1/-/packages/npm/' } },
  dependencies: {
    npm: {
      '@ist/tda': '^0.1.8',
      '@ist/sesh': '^0.8.2',
      '@ist/messenger-cli': { version: '^0.5.0', source: 'npm' },
      '@ist/loggable-cli': '^0.1.17',
    },
  },
  components: {
    clis: [
      { name: 'ifoo', package: '@ist/foo-cli' },
      { name: 'ibar', package: '@ist/bar-cli@^2.0.0' },
    ],
  },
  install: {},
};

const INSTALLED: Record<string, string> = {
  '@ist/tda': '0.1.9',
  '@ist/sesh': '0.9.0-dev.17',
  '@ist/messenger-cli': '0.5.0',
  '@ist/foo-cli': '3.1.0',
  '@ist/bar-cli': '1.5.0',
};
const lookup = (n: string) => INSTALLED[n];

let root: string;
let kitDir: string;
const savedEnv = { ...process.env };

beforeEach(() => {
  commands.length = 0;
  root = mkdtempSync(join(tmpdir(), 'skit-deps-control-'));
  kitDir = join(root, 'kit');
  mkdirSync(kitDir);
  writeFileSync(join(kitDir, 'skit.json'), JSON.stringify(MANIFEST));
  process.env = { ...savedEnv, IST_REGISTRY_URL: 'https://proxy.test.dev' };
});
afterEach(() => {
  process.env = { ...savedEnv };
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

const npmInstalls = () => commands.filter((c) => c.startsWith('npm install -g'));
const cliInstalls = () => commands.filter((c) => c.startsWith('glpkg install -g'));
const actions = (plan: { name: string; action: string }[] | undefined) =>
  Object.fromEntries((plan ?? []).map((e) => [e.name, e.action]));

describe('collectDeclaredDeps', () => {
  it('collects npm deps then clis (with version from the package spec)', () => {
    const deps = collectDeclaredDeps(MANIFEST as never);
    expect(deps.map((d) => `${d.kind}:${d.name}@${d.range}`)).toEqual([
      'npm:@ist/tda@^0.1.8',
      'npm:@ist/sesh@^0.8.2',
      'npm:@ist/messenger-cli@^0.5.0',
      'npm:@ist/loggable-cli@^0.1.17',
      'cli:@ist/foo-cli@latest',
      'cli:@ist/bar-cli@^2.0.0',
    ]);
  });
});

describe('installSkit deps modes', () => {
  it('default (satisfied): keeps in-range + above-range (no downgrade), installs absent + below-range', async () => {
    const messages: string[] = [];
    const result = await installSkit(kitDir, {
      source: 'gitlab',
      installedVersionLookup: lookup,
      onProgress: (m) => messages.push(m),
    });
    expect(result.success).toBe(true);
    expect(result.depsMode).toBe('satisfied');
    expect(actions(result.depPlan)).toEqual({
      '@ist/tda': 'keep',
      // D10 ②: 0.9.0-dev.17 is ABOVE ^0.8.2 -> kept, never downgraded
      '@ist/sesh': 'keep',
      '@ist/messenger-cli': 'keep',
      '@ist/loggable-cli': 'install',
      '@ist/foo-cli': 'keep',
      '@ist/bar-cli': 'change',
    });
    expect(
      messages.some(
        (m) => m.includes('⚠ @ist/sesh') && m.includes("'^0.8.2'") && m.includes('@test/deps-kit@1.0.0') && m.includes('is newer than kit range') && m.includes('kept')
      )
    ).toBe(true);
    const npm = npmInstalls().join('\n');
    expect(npm).not.toContain('@ist/sesh');
    expect(npm).toContain('@ist/loggable-cli@^0.1.17');
    expect(npm).not.toContain('@ist/tda');
    expect(npm).not.toContain('@ist/messenger-cli');
    expect(cliInstalls()).toEqual(['glpkg install -g @ist/bar-cli@^2.0.0 --source gitlab']);
  });

  it('D10 ② git-nested: 0.5.0 + ^0.4.0 kept (no global install); 0.4.3 + ^0.4.7 upgraded; absent installed; prerelease kept+warned', async () => {
    const write = (clis: { name: string; package: string }[]) =>
      writeFileSync(join(kitDir, 'skit.json'), JSON.stringify({ ...MANIFEST, dependencies: {}, components: { clis } }));
    const run = async (installed: Record<string, string>) => {
      commands.length = 0;
      const messages: string[] = [];
      const result = await installSkit(kitDir, {
        source: 'gitlab',
        installedVersionLookup: (n) => installed[n],
        onProgress: (m) => messages.push(m),
      });
      expect(result.success).toBe(true);
      return { result, messages, installs: cliInstalls() };
    };

    write([{ name: 'git-nested', package: 'git-nested@^0.4.0' }]);
    let r = await run({ 'git-nested': '0.5.0' });
    expect(r.result.depPlan?.[0]).toMatchObject({ action: 'keep', aboveRange: true });
    expect(r.installs).toEqual([]); // NOT downgraded
    expect(r.messages.join('\n')).toMatch(/git-nested: installed 0\.5\.0 is newer than kit range '\^0\.4\.0' \(@test\/deps-kit@1\.0\.0\) — kept/);

    write([{ name: 'git-nested', package: 'git-nested@^0.4.7' }]);
    r = await run({ 'git-nested': '0.4.3' });
    expect(r.installs).toEqual(['glpkg install -g git-nested@^0.4.7 --source gitlab']); // upgraded
    r = await run({});
    expect(r.installs).toEqual(['glpkg install -g git-nested@^0.4.7 --source gitlab']); // installed

    r = await run({ 'git-nested': '0.4.8-dev.1' });
    expect(r.result.depPlan?.[0]).toMatchObject({ action: 'keep', prereleaseKept: true });
    expect(r.installs).toEqual([]);
    expect(r.messages.join('\n')).toMatch(/installed prerelease 0\.4\.8-dev\.1 is not in kit range '\^0\.4\.7'.*kept/);
  });

  it('missing: installs only absent deps (prerelease sesh stays)', async () => {
    const result = await installSkit(kitDir, { source: 'gitlab', deps: 'missing', installedVersionLookup: lookup });
    expect(result.depPlan?.find((e) => e.name === '@ist/sesh')?.action).toBe('keep');
    const all = npmInstalls().join('\n');
    expect(all).toContain('@ist/loggable-cli');
    expect(all).not.toContain('@ist/sesh');
    expect(cliInstalls()).toEqual([]);
  });

  it('all: reinstalls everything (old behavior)', async () => {
    const result = await installSkit(kitDir, { source: 'gitlab', deps: 'all', installedVersionLookup: lookup });
    expect(Object.values(actions(result.depPlan)).every((a) => a === 'change' || a === 'install')).toBe(true);
    const all = npmInstalls().join('\n');
    for (const n of Object.keys(MANIFEST.dependencies.npm)) expect(all).toContain(n);
    expect(cliInstalls()).toHaveLength(2);
  });

  it('none (and legacy skipDependencies): no global installs, plan all skip', async () => {
    for (const opts of [{ deps: 'none' as const }, { skipDependencies: true }]) {
      commands.length = 0;
      const result = await installSkit(kitDir, { source: 'gitlab', installedVersionLookup: lookup, ...opts });
      expect(result.success).toBe(true);
      expect(result.depsMode).toBe('none');
      expect(Object.values(actions(result.depPlan)).every((a) => a === 'skip')).toBe(true);
      expect(npmInstalls()).toEqual([]);
      expect(cliInstalls()).toEqual([]);
    }
  });

  it('--skip-dep excludes npm deps and CLIs (by command name) in any mode', async () => {
    const result = await installSkit(kitDir, {
      source: 'gitlab',
      deps: 'all',
      skipDeps: ['@ist/sesh', 'ibar'],
      installedVersionLookup: lookup,
    });
    expect(result.depPlan?.find((e) => e.name === '@ist/sesh')?.action).toBe('skip');
    expect(result.depPlan?.find((e) => e.name === '@ist/bar-cli')?.action).toBe('skip');
    expect(npmInstalls().join('\n')).not.toContain('@ist/sesh');
    expect(cliInstalls()).toEqual(['glpkg install -g @ist/foo-cli --source gitlab']);
  });

  it('confirmChange: declining a risky change keeps the installed version', async () => {
    const asked: string[] = [];
    const result = await installSkit(kitDir, {
      source: 'gitlab',
      deps: 'all', // D10 ②: satisfied never downgrades; an explicit downgrade is --deps all
      installedVersionLookup: lookup,
      confirmChange: (e) => {
        asked.push(e.name);
        return false;
      },
    });
    // only sesh is risky (downgrade + prerelease→stable); bar-cli 1.5.0→^2 is an upgrade
    expect(asked).toEqual(['@ist/sesh']);
    expect(result.depPlan?.find((e) => e.name === '@ist/sesh')?.action).toBe('skip');
    expect(npmInstalls().join('\n')).not.toContain('@ist/sesh');
  });

  it('no confirmChange (non-TTY): risky change proceeds, plan printed via onProgress', async () => {
    const messages: string[] = [];
    await installSkit(kitDir, {
      source: 'gitlab',
      deps: 'all', // D10 ②: explicit downgrade path
      installedVersionLookup: lookup,
      onProgress: (m) => messages.push(m),
    });
    expect(messages.some((m) => m.includes('⚠ @ist/sesh') && m.includes('--deps missing'))).toBe(true);
    expect(npmInstalls().join('\n')).toContain('@ist/sesh@^0.8.2');
  });

  it('detection without an injected lookup uses one `npm root -g` (failure => absent => install)', async () => {
    const result = await installSkit(kitDir, { source: 'gitlab' });
    expect(commands.filter((c) => c === 'npm root -g').length).toBeLessThanOrEqual(1);
    expect(Object.values(actions(result.depPlan)).every((a) => a === 'install')).toBe(true);
  });
});

describe('installSkit dry-run', () => {
  it('local dir: plans without installing anything', async () => {
    const result = await installSkit(kitDir, { dryRun: true, installedVersionLookup: lookup });
    expect(result.success).toBe(true);
    expect(result.depPlan).toHaveLength(6);
    expect(npmInstalls()).toEqual([]);
    expect(cliInstalls()).toEqual([]);
  });

  it('remote kit: fetched to staging, manifest + plan returned, staging cleaned, nothing installed', async () => {
    // Build a kit tarball the stubbed proxy will serve.
    const tgz = join(root, 'kit.tgz');
    await tar.c({ gzip: true, file: tgz, cwd: kitDir }, ['skit.json']);
    const body = readFileSync(tgz);
    const seen: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        seen.push(String(url));
        if (String(url).includes('/versions')) {
          const pkg = String(url).includes('deps-kit') ? '@test/deps-kit' : 'x';
          const resolved = pkg === '@test/deps-kit' ? '1.0.0' : '0.1.10';
          return new Response(
            JSON.stringify({ name: pkg, versions: [resolved], latest: resolved, rangeSupported: true, resolved }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(body, { status: 200 });
      })
    );

    const result = await installSkit('@test/deps-kit@1.0.0', {
      dryRun: true,
      checkNewerInRange: true,
      installedVersionLookup: lookup,
    });
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.manifest?.name).toBe('@test/deps-kit');
    const tda = result.depPlan?.find((e) => e.name === '@ist/tda');
    expect(tda).toMatchObject({ action: 'keep', newerInRange: '0.1.10' });
    expect(npmInstalls()).toEqual([]);
    expect(cliInstalls()).toEqual([]);
    expect(seen.some((u) => u.includes('deps-kit') && u.endsWith('.tar.gz'))).toBe(true);
    expect(existsSync(join(tmpdir(), 'skit-staging', '_test_deps-kit_1.0.0'))).toBe(false);
  });

  it('newer-in-range is NOT looked up without dryRun', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await installSkit(kitDir, { source: 'gitlab', checkNewerInRange: true, installedVersionLookup: lookup });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('CLI option mapping', () => {
  it('--no-deps => none; --deps validated; undefined => lib default', () => {
    expect(resolveCliDepsMode(false)).toBe('none');
    expect(resolveCliDepsMode(undefined)).toBeUndefined();
    expect(resolveCliDepsMode('missing')).toBe('missing');
    expect(() => resolveCliDepsMode('bogus')).toThrow(/Invalid --deps/);
  });
  it('--skip-dep is repeatable and comma-splittable', () => {
    expect(collectSkipDep('b', collectSkipDep('a'))).toEqual(['a', 'b']);
    expect(collectSkipDep('a, b')).toEqual(['a', 'b']);
  });
});
