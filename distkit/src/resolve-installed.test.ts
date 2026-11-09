/**
 * Installed-closure resolve (ADR0005 P2 / D-2.2) — read an already-resolved npm
 * `package-lock.json` DIRECTLY into a canonical LockfileV2 (no re-walk / no network).
 * Proves: pure/sync + deterministic (2x-identical bytes), manifest routing honored,
 * isDirect/requestedBy derivation, dev filtering, manifestDigest binding, fail-loud
 * on an empty/versionless closure, and async enrich (visibility→accessTier + groupId).
 */
import { describe, it, expect } from 'vitest';
import type { DistkitManifest, GitLabEnrichFn } from './index.js';
import {
  resolveInstalledClosure,
  serializeLock,
  computeManifestDigest,
  verifyAgainstManifest,
  parseLock,
  type PackageLockJson,
} from './index.js';

/** Manifest: @ist scope routed to a proxy; @ist/beta declared proxy-origin. */
const MANIFEST: DistkitManifest = {
  manifestVersion: 1,
  target: '@ist/app',
  ecosystemDefault: 'npm',
  registry: {
    '@ist': { group: 'microwiseai', url: 'https://proxy.example/npm/', ecosystem: 'npm' },
  },
  accessTier: 'licensed',
  packageOrigins: [{ scope: '@ist', name: 'beta', group: 'microwiseai', resolvedFromIntent: 'proxy' }],
};

/** A resolved package-lock closure: root @ist/app@0.1.0 → @ist/beta (proxy) + @ext/lib (native, has a dev dep). */
const LOCK: PackageLockJson = {
  packages: {
    '': {
      name: '@ist/app',
      version: '0.1.0',
      dependencies: { '@ist/beta': '^1.0.0', '@ext/lib': '^2.0.0' },
      devDependencies: { '@ext/tool': '^3.0.0' },
    },
    'node_modules/@ist/beta': { version: '1.2.0', dependencies: { '@ext/lib': '^2.0.0' } },
    'node_modules/@ext/lib': { version: '2.4.1' },
    'node_modules/@ext/tool': { version: '3.1.0', dev: true },
  },
};

const entry = <T extends { name: string }>(lock: { packages: readonly T[] }, name: string): T =>
  lock.packages.find((p) => p.name === name)!;

describe('resolveInstalledClosure — pure/sync core', () => {
  it('reads the closure into a LockfileV2 (prod-only by default; dev node dropped)', () => {
    const lock = resolveInstalledClosure(LOCK, MANIFEST) as ReturnType<typeof parseLock>;
    expect(lock.lockfileVersion).toBe(2);
    expect(lock.generatedFor).toBe('@ist/app@0.1.0');
    const names = lock.packages.map((p) => p.name).sort();
    expect(names).toEqual(['@ext/lib', '@ist/beta']); // @ext/tool (dev) excluded
  });

  it('honors manifest routing (@ist/beta → proxy group/url; @ext/lib → npmjs-public)', () => {
    const lock = resolveInstalledClosure(LOCK, MANIFEST) as ReturnType<typeof parseLock>;
    const beta = entry(lock, '@ist/beta')!;
    expect(beta.resolvedFrom).toBe('our-proxy');
    expect(beta.group).toBe('microwiseai');
    expect(beta.url).toBe('https://proxy.example/npm/');
    expect(beta.version).toBe('1.2.0');
    const lib = entry(lock, '@ext/lib')!;
    expect(lib.resolvedFrom).toBe('npmjs-public');
    expect(lib.group).toBeNull();
  });

  it('derives isDirect + requestedBy (name-based; root → target name)', () => {
    const lock = resolveInstalledClosure(LOCK, MANIFEST) as ReturnType<typeof parseLock>;
    const beta = entry(lock, '@ist/beta')!;
    expect(beta.isDirect).toBe(true);
    expect(beta.requestedBy).toEqual(['@ist/app']);
    const lib = entry(lock, '@ext/lib')!;
    expect(lib.isDirect).toBe(true);
    // requested by BOTH the root (direct) and @ist/beta (transitive) — deduped + sorted.
    expect(lib.requestedBy).toEqual(['@ist/app', '@ist/beta']);
  });

  it('accessTier defaults to manifest.accessTier; installer = npm', () => {
    const lock = resolveInstalledClosure(LOCK, MANIFEST) as ReturnType<typeof parseLock>;
    expect(entry(lock, '@ext/lib')!.accessTier).toBe('licensed');
    expect(entry(lock, '@ext/lib')!.installer).toBe('npm');
  });

  it('includeDev pulls the dev node in', () => {
    const lock = resolveInstalledClosure(LOCK, MANIFEST, { includeDev: true }) as ReturnType<typeof parseLock>;
    expect(lock.packages.map((p) => p.name).sort()).toEqual(['@ext/lib', '@ext/tool', '@ist/beta']);
  });

  it('DETERMINISTIC: 2x runs serialize to byte-identical strings, no gitlabGroupId key', () => {
    const a = serializeLock(resolveInstalledClosure(LOCK, MANIFEST) as ReturnType<typeof parseLock>);
    const b = serializeLock(resolveInstalledClosure(LOCK, MANIFEST) as ReturnType<typeof parseLock>);
    expect(a).toBe(b);
    expect(a.includes('gitlabGroupId')).toBe(false);
  });

  it('manifestDigest binds to the manifest (reader verifies)', () => {
    const lock = resolveInstalledClosure(LOCK, MANIFEST) as ReturnType<typeof parseLock>;
    expect(lock.manifestDigest).toBe(computeManifestDigest(MANIFEST as unknown as Record<string, unknown>));
    // round-trips through the frozen reader + digest verification.
    const frozen = parseLock(serializeLock(lock));
    expect(() => verifyAgainstManifest(frozen, MANIFEST as unknown as Record<string, unknown>)).not.toThrow();
  });

  it('FAIL-LOUD: a non-link node without a version', () => {
    const bad: PackageLockJson = {
      packages: { '': { name: '@ist/app', version: '0.1.0', dependencies: { x: '1' } }, 'node_modules/x': {} },
    };
    expect(() => resolveInstalledClosure(bad, MANIFEST)).toThrow(/no resolved version/);
  });

  it('FAIL-LOUD: an empty closure refuses to emit', () => {
    const empty: PackageLockJson = { packages: { '': { name: '@ist/app', version: '0.1.0' } } };
    expect(() => resolveInstalledClosure(empty, MANIFEST)).toThrow(/empty lock/);
  });

  it('link workspace nodes are skipped', () => {
    const withLink: PackageLockJson = {
      packages: {
        '': { name: '@ist/app', version: '0.1.0', dependencies: { '@ext/lib': '^2.0.0', ws: '*' } },
        'node_modules/@ext/lib': { version: '2.4.1' },
        'node_modules/ws': { link: true, resolved: '../ws' } as never,
      },
    };
    const lock = resolveInstalledClosure(withLink, MANIFEST) as ReturnType<typeof parseLock>;
    expect(lock.packages.map((p) => p.name)).toEqual(['@ext/lib']);
  });
});

describe('resolveInstalledClosure — async enrich', () => {
  it('applies visibility→accessTier + numeric gitlabGroupId per node', async () => {
    const enrich: GitLabEnrichFn = async (name) =>
      name === '@ist/beta'
        ? { accessTier: 'authenticated', groupId: 110834981 }
        : { accessTier: 'public' };
    const lock = await resolveInstalledClosure(LOCK, MANIFEST, { enrich });
    const beta = entry(lock, '@ist/beta')! as typeof lock.packages[number] & { gitlabGroupId?: number };
    expect(beta.accessTier).toBe('authenticated');
    expect(beta.gitlabGroupId).toBe(110834981);
    const lib = entry(lock, '@ext/lib')! as typeof lock.packages[number] & { gitlabGroupId?: number };
    expect(lib.accessTier).toBe('public');
    expect('gitlabGroupId' in lib).toBe(false); // omitted when enrich returns no groupId
    // the field serializes (present-key canonical) only for the enriched entry.
    expect(serializeLock(lock).includes('gitlabGroupId')).toBe(true);
  });

  it('enrich absent ⇒ sync (not a Promise)', () => {
    const lock = resolveInstalledClosure(LOCK, MANIFEST);
    expect(lock instanceof Promise).toBe(false);
  });
});

/**
 * ADR0005 §A — AUTHORED gitlabGroupId preference (authored > port-groupId). An
 * origin that authors the numeric gitlabGroupId is the OFFLINE authority: it is
 * emitted directly (no enrich needed) and wins over the enrich-port's groupId.
 * The port is STILL called for every node — only its groupId is overridden;
 * accessTier enrichment is preserved byte/behavior identically to pre-§A.
 */
describe('resolveInstalledClosure — authored gitlabGroupId preference (ADR0005 §A)', () => {
  /** Same as MANIFEST but @ist/beta ALSO authors a numeric gitlabGroupId. */
  const MANIFEST_AUTHORED: DistkitManifest = {
    ...MANIFEST,
    packageOrigins: [
      {
        scope: '@ist',
        name: 'beta',
        group: 'microwiseai',
        resolvedFromIntent: 'proxy',
        gitlabGroupId: 42424242,
      },
    ],
  };

  it('authored present ⇒ emitted in the sync (no-enrich) path — no port needed', () => {
    const lock = resolveInstalledClosure(MANIFEST_AUTHORED_LOCK(), MANIFEST_AUTHORED) as ReturnType<
      typeof parseLock
    >;
    const beta = entry(lock, '@ist/beta') as typeof lock.packages[number] & { gitlabGroupId?: number };
    expect(beta.gitlabGroupId).toBe(42424242);
    // routing group slug is UNCHANGED — the numeric id is a distinct projection.
    expect(beta.group).toBe('microwiseai');
    // survives a serialize→parse round-trip as a typed numeric value (robust: no
    // substring match) — even without any enrich injection.
    const reparsed = parseLock(serializeLock(lock));
    const betaRT = reparsed.packages.find((p) => p.name === '@ist/beta') as typeof lock.packages[number] & {
      gitlabGroupId?: number;
    };
    expect(betaRT.gitlabGroupId).toBe(42424242);
    // a non-authored node carries NO gitlabGroupId.
    const lib = entry(lock, '@ext/lib') as typeof lock.packages[number] & { gitlabGroupId?: number };
    expect('gitlabGroupId' in lib).toBe(false);
  });

  it('authored gid WINS over the port groupId, while the port is STILL called (tier preserved)', async () => {
    const calls: string[] = [];
    const enrich: GitLabEnrichFn = async (name) => {
      calls.push(name);
      // The port returns a DIFFERENT groupId for @ist/beta (authored must win)
      // AND a visibility→accessTier that MUST still be applied (tier preserved).
      return name === '@ist/beta'
        ? { accessTier: 'authenticated', groupId: 999 }
        : { accessTier: 'public' };
    };
    const lock = await resolveInstalledClosure(MANIFEST_AUTHORED_LOCK(), MANIFEST_AUTHORED, {
      enrich,
    });
    const beta = entry(lock, '@ist/beta') as typeof lock.packages[number] & { gitlabGroupId?: number };
    // ★ groupId preference: authored (42424242) wins over the port value (999).
    expect(beta.gitlabGroupId).toBe(42424242);
    // tier is NOT affected by §A — the port's accessTier is applied as before.
    expect(beta.accessTier).toBe('authenticated');
    // the port IS still consulted for the authored node (no port-skip; tier byte/behavior identical)…
    expect(calls).toContain('@ist/beta');
    // …and non-authored nodes enrich as usual.
    expect(calls).toContain('@ext/lib');
  });

  it('authored ABSENT ⇒ falls back to the enrich port (no regression)', async () => {
    const calls: string[] = [];
    const enrich: GitLabEnrichFn = async (name) => {
      calls.push(name);
      return name === '@ist/beta'
        ? { accessTier: 'authenticated', groupId: 110834981 }
        : { accessTier: 'public' };
    };
    // MANIFEST (no authored gid) ⇒ every node enriches, port supplies the groupId.
    const lock = await resolveInstalledClosure(LOCK, MANIFEST, { enrich });
    const beta = entry(lock, '@ist/beta') as typeof lock.packages[number] & { gitlabGroupId?: number };
    expect(beta.gitlabGroupId).toBe(110834981);
    expect(calls).toContain('@ist/beta'); // port WAS called (no authored short-circuit).
  });
});

/** Fresh copy of the closure lock (avoids shared-mutable fixtures across tests). */
function MANIFEST_AUTHORED_LOCK(): PackageLockJson {
  return {
    packages: {
      '': {
        name: '@ist/app',
        version: '0.1.0',
        dependencies: { '@ist/beta': '^1.0.0', '@ext/lib': '^2.0.0' },
      },
      'node_modules/@ist/beta': { version: '1.2.0', dependencies: { '@ext/lib': '^2.0.0' } },
      'node_modules/@ext/lib': { version: '2.4.1' },
    },
  };
}
