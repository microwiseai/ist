/**
 * npm EcosystemAdapter (Phase-2a / B2) driven by a STUB PackumentPort (NO real
 * network). Proves client-side resolution: range→exact max-satisfying, dist-tag
 * + exact resolution, fail-loud on missing package/version/unsatisfiable range,
 * one-level transitive fetch, dev/optional/peer handling, and a full deterministic
 * walk (2x identical) via createClosureResolver.
 */
import { describe, it, expect } from 'vitest';
import {
  createNpmAdapter,
  createFetchPackumentPort,
  encodePackageName,
  PackumentResolutionError,
  type Packument,
  type PackumentPort,
} from './npm.js';
import {
  createClosureResolver,
  walkClosure,
  ClosureResolverNotImplementedError,
  type ClosureRoot,
} from '../index.js';

/** A fixed in-memory registry → a deterministic stub PackumentPort. */
const REGISTRY: Record<string, Packument> = {
  '@x/a': {
    'dist-tags': { latest: '1.2.0', next: '2.0.0-rc.1' },
    versions: {
      '1.0.0': { dependencies: { '@x/b': '^1.0.0' } },
      '1.2.0': { dependencies: { '@x/b': '^1.0.0' }, optionalDependencies: { '@x/opt': '^1.0.0' } },
      '2.0.0-rc.1': { dependencies: { '@x/b': '^1.0.0' } },
    },
  },
  '@x/b': {
    'dist-tags': { latest: '1.5.0' },
    versions: { '1.0.0': {}, '1.4.2': {}, '1.5.0': { dependencies: {} } },
  },
  '@x/opt': { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': {} } },
  '@x/dev': { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': {} } },
};

function stubPort(registry: Record<string, Packument> = REGISTRY): PackumentPort {
  return {
    async fetchPackument(name) {
      const p = registry[name];
      if (!p) throw new PackumentResolutionError(`stub: no packument for "${name}"`);
      return p;
    },
  };
}

const adapter = createNpmAdapter(stubPort());

describe('npmAdapter.resolveVersion', () => {
  it('range → deterministic MAX-satisfying exact version', async () => {
    expect(await adapter.resolveVersion('@x/b', '^1.0.0')).toBe('1.5.0'); // max of 1.0.0/1.4.2/1.5.0
    expect(await adapter.resolveVersion('@x/b', '~1.4.0')).toBe('1.4.2'); // tilde caps at 1.4.x
  });

  it('dist-tag → the tagged exact version', async () => {
    expect(await adapter.resolveVersion('@x/a', 'latest')).toBe('1.2.0');
    expect(await adapter.resolveVersion('@x/a', 'next')).toBe('2.0.0-rc.1');
  });

  it('exact → passes through when present', async () => {
    expect(await adapter.resolveVersion('@x/a', '1.0.0')).toBe('1.0.0');
  });

  it('FAIL-LOUD: exact version not present', async () => {
    await expect(adapter.resolveVersion('@x/a', '9.9.9')).rejects.toBeInstanceOf(PackumentResolutionError);
  });

  it('FAIL-LOUD: no version satisfies the range', async () => {
    await expect(adapter.resolveVersion('@x/b', '^9.0.0')).rejects.toThrow(/no version of "@x\/b" satisfies/);
  });

  it('FAIL-LOUD: dist-tag missing', async () => {
    await expect(adapter.resolveVersion('@x/b', 'canary')).rejects.toThrow(/dist-tag "canary" not found/);
  });

  it('FAIL-LOUD: package missing (port throws, surfaced)', async () => {
    await expect(adapter.resolveVersion('@x/nope', '^1.0.0')).rejects.toBeInstanceOf(PackumentResolutionError);
  });
});

describe('npmAdapter.fetchDependencies (one level)', () => {
  it('returns a version’s deps + optional (optional flagged), no dev', async () => {
    const deps = await adapter.fetchDependencies('@x/a', '1.2.0');
    expect(deps).toEqual([
      { name: '@x/b', spec: '^1.0.0', ecosystem: 'npm' },
      { name: '@x/opt', spec: '^1.0.0', ecosystem: 'npm', optional: true },
    ]);
  });

  it('FAIL-LOUD when the exact version is absent', async () => {
    await expect(adapter.fetchDependencies('@x/a', '9.9.9')).rejects.toThrow(/cannot fetch its dependencies/);
  });
});

describe('npmAdapter.parseDependencies (package.json shape)', () => {
  it('emits deps (required) + optional + dev(flagged) + peer(as optional)', () => {
    const deps = createNpmAdapter(stubPort()).parseDependencies({
      dependencies: { '@x/b': '^1.0.0' },
      optionalDependencies: { '@x/opt': '^1.0.0' },
      devDependencies: { '@x/dev': '^1.0.0' },
      peerDependencies: { '@x/peer': '^1.0.0' },
    });
    expect(deps).toEqual([
      { name: '@x/b', spec: '^1.0.0', ecosystem: 'npm' },
      { name: '@x/opt', spec: '^1.0.0', ecosystem: 'npm', optional: true },
      { name: '@x/dev', spec: '^1.0.0', ecosystem: 'npm', dev: true },
      { name: '@x/peer', spec: '^1.0.0', ecosystem: 'npm', optional: true }, // includePeer default
    ]);
  });

  it('includePeer:false excludes peers from the closure', () => {
    const deps = createNpmAdapter(stubPort(), { includePeer: false }).parseDependencies({
      dependencies: { '@x/b': '^1.0.0' },
      peerDependencies: { '@x/peer': '^1.0.0' },
    });
    expect(deps.map((d) => d.name)).toEqual(['@x/b']);
  });

  it('duplicate name: required (dependencies) wins over optional', () => {
    const deps = createNpmAdapter(stubPort()).parseDependencies({
      dependencies: { '@x/b': '^1.0.0' },
      optionalDependencies: { '@x/b': '^2.0.0' },
    });
    expect(deps).toEqual([{ name: '@x/b', spec: '^1.0.0', ecosystem: 'npm' }]);
  });
});

describe('full walk via createClosureResolver (deterministic)', () => {
  const root: ClosureRoot = {
    name: '@x/root',
    version: '1.0.0',
    manifest: { dependencies: { '@x/a': '^1.0.0' } },
  };
  const resolve = createClosureResolver({ npm: createNpmAdapter(stubPort()) });

  it('resolves the transitive closure with client-side versions', async () => {
    const out = await resolve([root]);
    expect(out.map((e) => `${e.name}@${e.version}`)).toEqual([
      '@x/a@1.2.0', // ^1.0.0 → max non-prerelease satisfying
      '@x/b@1.5.0', // transitive, ^1.0.0 → 1.5.0
      '@x/opt@1.0.0', // optionalDependency of @x/a@1.2.0
    ]);
    expect(out.find((e) => e.name === '@x/a')).toMatchObject({ isDirect: true, installer: 'npm' });
    expect(out.find((e) => e.name === '@x/b')).toMatchObject({ isDirect: false, requestedBy: ['@x/a'] });
  });

  it('is DETERMINISTIC — 2x identical bytes', async () => {
    const a = await resolve([root]);
    const b = await resolve([root]);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('dev deps: excluded by default, included with includeDev', async () => {
    const devRoot: ClosureRoot = {
      name: '@x/root',
      version: '1.0.0',
      manifest: { dependencies: { '@x/b': '^1.0.0' }, devDependencies: { '@x/dev': '^1.0.0' } },
    };
    const prod = await resolve([devRoot]);
    expect(prod.map((e) => e.name)).toEqual(['@x/b']);
    const withDev = await resolve([devRoot], { includeDev: true });
    expect(withDev.map((e) => e.name)).toEqual(['@x/b', '@x/dev']);
  });
});

describe('resolveClosure / createClosureResolver fail-loud on empty registry', () => {
  it('createClosureResolver({}) throws (no adapters)', () => {
    expect(() => createClosureResolver({})).toThrow(ClosureResolverNotImplementedError);
  });

  it('walkClosure still drives an injected adapter directly', async () => {
    const out = await walkClosure(
      [{ name: '@x/root', version: '1.0.0', manifest: { dependencies: { '@x/b': '^1.0.0' } } }],
      { npm: createNpmAdapter(stubPort()) },
    );
    expect(out.map((e) => e.name)).toEqual(['@x/b']);
  });
});

describe('createFetchPackumentPort (injected URL + auth, stub fetch)', () => {
  it('GETs {registryUrl}/{encoded name} with Bearer, parses the packument', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fakeFetch = (async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, headers: init.headers });
      return {
        ok: true,
        status: 200,
        async json() {
          return { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': {} } };
        },
        async text() {
          return '';
        },
      };
    }) as unknown as typeof fetch;

    const port = createFetchPackumentPort({
      registryUrl: 'https://proxy.example/npm/',
      token: 'secret',
      fetchImpl: fakeFetch,
    });
    const pack = await port.fetchPackument('@ist/beta');
    expect(pack['dist-tags'].latest).toBe('1.0.0');
    expect(calls[0].url).toBe('https://proxy.example/npm/@ist%2fbeta'); // injected URL, no npmjs default
    expect(calls[0].headers.Authorization).toBe('Bearer secret');
    expect(encodePackageName('@ist/beta')).toBe('@ist%2fbeta');
  });

  it('FAIL-LOUD on a non-2xx registry response', async () => {
    const fakeFetch = (async () => ({
      ok: false,
      status: 404,
      async text() {
        return 'not found';
      },
    })) as unknown as typeof fetch;
    const port = createFetchPackumentPort({ registryUrl: 'https://proxy.example', fetchImpl: fakeFetch });
    await expect(port.fetchPackument('@x/missing')).rejects.toThrow(/registry returned 404/);
  });
});
