/**
 * Resolve pipeline (N3) — manifest INTENT ⋈ walked closure → deterministic,
 * digest-bound LockfileV2. Driven by STUB adapters (Phase-2 = real adapters).
 * Proves: deterministic 2x-identical bytes, manifest routing honored in output,
 * manifestDigest binding (reader verifies), N2 file integration, source mapping.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NPMJS_PUBLIC_REGISTRY_URL, PYPI_PUBLIC_REGISTRY_URL } from '@microwiseai/distkit-schema';
import type { DistkitManifest } from '@microwiseai/distkit-schema';
import {
  resolveManifestToLock,
  resolveManifestFileToLock,
  defaultResolvedFrom,
  serializeLock,
  computeManifestDigest,
  verifyAgainstManifest,
  parseLock,
  writeManifest,
  MANIFEST_FILENAME,
} from './index.js';
import type { ClosureRoot, DeclaredDep, EcosystemAdapter } from './index.js';

type Graph = Record<string, DeclaredDep[]>;
function stubAdapter(ecosystem: string, graph: Graph): EcosystemAdapter {
  return {
    ecosystem,
    parseDependencies: (m) => (m as { deps?: DeclaredDep[] }).deps ?? [],
    resolveVersion: async (_n, spec) => spec.replace(/^\D*/, '') || '0.0.0',
    fetchDependencies: async (name) => graph[name] ?? [],
  };
}

/** Manifest: @ist scope routed to a proxy; @ist/beta declared as proxy-origin. */
const MANIFEST: DistkitManifest = {
  manifestVersion: 1,
  target: '@ist/app',
  ecosystemDefault: 'npm',
  registry: {
    '@ist': { group: 'microwiseai', url: 'https://proxy.example/npm/', ecosystem: 'npm' },
  },
  accessTier: 'licensed',
  packageOrigins: [
    { scope: '@ist', name: 'beta', group: 'microwiseai', resolvedFromIntent: 'proxy' },
  ],
};

/** Root publishing @ist/app; deps: an @ist proxy pkg + a third-party native pkg. */
const ROOTS: ClosureRoot[] = [
  {
    name: '@ist/app',
    version: '0.1.0',
    manifest: { deps: [{ name: '@ist/beta', spec: '^1.0.0' }, { name: '@ext/lib', spec: '^2.0.0' }] },
  },
];
const ADAPTERS = { npm: stubAdapter('npm', { '@ist/beta': [], '@ext/lib': [] }) };
const entry = (lock: { packages: { name: string }[] }, name: string) =>
  lock.packages.find((p) => p.name === name);

const tmpDirs: string[] = [];
afterAll(() => tmpDirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('resolveManifestToLock — manifest intent honored in output routing', () => {
  it('a proxy-intent scoped dep routes to our-proxy with the manifest group+url', async () => {
    const lock = await resolveManifestToLock(MANIFEST, ROOTS, ADAPTERS);
    expect(entry(lock, '@ist/beta')).toMatchObject({
      resolvedFrom: 'our-proxy',
      group: 'microwiseai',
      url: 'https://proxy.example/npm/',
      installer: 'npm',
      accessTier: 'licensed', // manifest target-tier applied as default observation
      isDirect: true,
    });
  });

  it('an un-routed third-party dep falls back to native npmjs-public (url forced)', async () => {
    const lock = await resolveManifestToLock(MANIFEST, ROOTS, ADAPTERS);
    expect(entry(lock, '@ext/lib')).toMatchObject({
      resolvedFrom: 'npmjs-public',
      group: null,
      url: NPMJS_PUBLIC_REGISTRY_URL,
    });
  });

  it('derives generatedFor from the root matching manifest.target', async () => {
    const lock = await resolveManifestToLock(MANIFEST, ROOTS, ADAPTERS);
    expect(lock.generatedFor).toBe('@ist/app@0.1.0');
  });

  it('ADR0005 §A: an AUTHORED gitlabGroupId flows resolve→walk→writeLock onto the LockEntry', async () => {
    const authored: DistkitManifest = {
      ...MANIFEST,
      packageOrigins: [
        { scope: '@ist', name: 'beta', group: 'microwiseai', resolvedFromIntent: 'proxy', gitlabGroupId: 42424242 },
      ],
    };
    const lock = await resolveManifestToLock(authored, ROOTS, ADAPTERS);
    const beta = entry(lock, '@ist/beta') as unknown as { group: string | null; gitlabGroupId?: number };
    expect(beta.gitlabGroupId).toBe(42424242);
    // the numeric id is a distinct projection — the routing group slug is unchanged.
    expect(beta.group).toBe('microwiseai');
    // an origin WITHOUT an authored gid emits no gitlabGroupId key.
    const lib = entry(lock, '@ext/lib') as unknown as { gitlabGroupId?: number };
    expect('gitlabGroupId' in lib).toBe(false);
    // survives a serialize→parse round-trip as a typed numeric value (robust: no
    // substring match — the parsed LockEntry carries the exact gitlabGroupId).
    const reparsed = parseLock(serializeLock(lock));
    const betaRT = reparsed.packages.find((p) => p.name === '@ist/beta') as unknown as {
      gitlabGroupId?: number;
    };
    expect(betaRT.gitlabGroupId).toBe(42424242);
  });
});

describe('resolveManifestToLock — determinism (2x identical bytes)', () => {
  it('two resolves of the same inputs serialize byte-identically', async () => {
    const a = await resolveManifestToLock(MANIFEST, ROOTS, ADAPTERS);
    const b = await resolveManifestToLock(MANIFEST, ROOTS, ADAPTERS);
    expect(serializeLock(a)).toBe(serializeLock(b));
  });

  it('is stable regardless of root dep order (writeLock canonicalizes)', async () => {
    const reordered: ClosureRoot[] = [
      {
        name: '@ist/app',
        version: '0.1.0',
        manifest: { deps: [{ name: '@ext/lib', spec: '^2.0.0' }, { name: '@ist/beta', spec: '^1.0.0' }] },
      },
    ];
    const a = await resolveManifestToLock(MANIFEST, ROOTS, ADAPTERS);
    const b = await resolveManifestToLock(MANIFEST, reordered, ADAPTERS);
    expect(serializeLock(a)).toBe(serializeLock(b));
  });
});

describe('resolveManifestToLock — manifestDigest binding (N2)', () => {
  it('the lock is digest-bound and passes reader.verifyAgainstManifest', async () => {
    const lock = await resolveManifestToLock(MANIFEST, ROOTS, ADAPTERS);
    expect(lock.manifestDigest).toBe(
      computeManifestDigest(MANIFEST as unknown as Record<string, unknown>),
    );
    // Reader binding: recomputing the digest off the manifest matches the lock.
    expect(() => verifyAgainstManifest(lock, MANIFEST as unknown as Record<string, unknown>)).not.toThrow();
    // And the produced lock is a structurally valid v2 lock (parseLock).
    expect(() => parseLock(serializeLock(lock))).not.toThrow();
    // A different manifest breaks the binding.
    expect(() =>
      verifyAgainstManifest(lock, { ...MANIFEST, target: '@ist/other' } as unknown as Record<string, unknown>),
    ).toThrow(/manifest digest mismatch/);
  });
});

describe('resolveManifestFileToLock — N2 file integration', () => {
  it('reads a manifest from disk and resolves it to the same lock', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'distkit-resolve-'));
    tmpDirs.push(dir);
    const path = join(dir, MANIFEST_FILENAME);
    writeManifest(path, MANIFEST);
    const fromFile = await resolveManifestFileToLock(path, ROOTS, ADAPTERS);
    const fromObject = await resolveManifestToLock(MANIFEST, ROOTS, ADAPTERS);
    expect(serializeLock(fromFile)).toBe(serializeLock(fromObject));
  });
});

// ---------------------------------------------------------------------------
// 0.4.0 (ADR 0003) — ecosystem-neutral (group, name) routing in the pipeline.
// ---------------------------------------------------------------------------

/** Manifest: an UNSCOPED pypi package routed by its (group, name) origin. */
const PYPI_MANIFEST: DistkitManifest = {
  manifestVersion: 1,
  target: 'app',
  ecosystemDefault: 'pypi',
  registry: {}, // no npm scope-map — pypi routes purely by (group, name)
  accessTier: 'licensed',
  packageOrigins: [
    {
      name: 'requests',
      group: 'py-group',
      ecosystem: 'pypi',
      url: 'https://gitlab.example/pypi/',
      resolvedFromIntent: 'gitlab',
    },
  ],
};
const PYPI_ROOTS: ClosureRoot[] = [
  {
    name: 'app',
    version: '0.1.0',
    ecosystem: 'pypi',
    manifest: { deps: [{ name: 'requests', spec: '^2.0.0' }] },
  },
];
const PYPI_ADAPTERS = { pypi: stubAdapter('pypi', { requests: [] }) };

describe('resolveManifestToLock — ecosystem-neutral (unscoped) routing (0.4.0)', () => {
  it('an UNSCOPED pypi dep routes by (group, name) — no scope, no throw', async () => {
    const lock = await resolveManifestToLock(PYPI_MANIFEST, PYPI_ROOTS, PYPI_ADAPTERS);
    expect(entry(lock, 'requests')).toMatchObject({
      resolvedFrom: 'gitlab-registry',
      group: 'py-group',
      url: 'https://gitlab.example/pypi/',
      installer: 'pip',
      isDirect: true,
    });
  });

  it('is deterministic — two resolves serialize byte-identically (lock frozen)', async () => {
    const a = await resolveManifestToLock(PYPI_MANIFEST, PYPI_ROOTS, PYPI_ADAPTERS);
    const b = await resolveManifestToLock(PYPI_MANIFEST, PYPI_ROOTS, PYPI_ADAPTERS);
    expect(serializeLock(a)).toBe(serializeLock(b));
  });

  it('an AMBIGUOUS unscoped identity (same name, differing groups) FAILS LOUD', async () => {
    const ambiguous: DistkitManifest = {
      ...PYPI_MANIFEST,
      packageOrigins: [
        { name: 'requests', group: 'group-a', ecosystem: 'pypi' },
        { name: 'requests', group: 'group-b', ecosystem: 'pypi' },
      ],
    };
    await expect(resolveManifestToLock(ambiguous, PYPI_ROOTS, PYPI_ADAPTERS)).rejects.toThrow(
      /ambiguous origin for ecosystem-neutral package "requests"/,
    );
  });
});

describe('defaultResolvedFrom — neutral source→origin mapping', () => {
  it('native maps by ecosystem (npm=C4 default), proxy/gitlab are ecosystem-orthogonal', () => {
    expect(defaultResolvedFrom('native', 'npm')).toBe('npmjs-public');
    expect(defaultResolvedFrom('native', 'pypi')).toBe('pypi-public');
    expect(defaultResolvedFrom('npm', 'npm')).toBe('npmjs-public'); // deprecated alias of native
    expect(defaultResolvedFrom('proxy', 'npm')).toBe('our-proxy');
    expect(defaultResolvedFrom('proxy', 'pypi')).toBe('our-proxy');
    expect(defaultResolvedFrom('gitlab', 'pypi')).toBe('gitlab-registry');
  });

  it('throws on an unknown source', () => {
    expect(() => defaultResolvedFrom('crates' as never, 'npm')).toThrow(/cannot map DependencySource/);
  });
});
