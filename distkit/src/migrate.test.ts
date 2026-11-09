/**
 * Legacy lock migration (ADR0005 P2 / D-2.3) — pure codemod → canonical LockfileV2.
 * Proves: §A-1 field mapping (npmName→name, gitlabGroup→group, visibility→accessTier,
 * edges→requestedBy, gitlabGroupId→gitlabGroupId?), clone-lineage shed, deterministic
 * canonical bytes (via writeLock/serializeLock), reader-valid output, and fail-loud
 * on missing manifestDigest / unidentified entry.
 */
import { describe, it, expect } from 'vitest';
import { migrateLock, serializeLock, parseLock, isLockfileV2 } from './index.js';

/** A legacy @mwd/lock v1 ResolvedLock with clone-lineage fields to be SHED. */
const LEGACY = {
  version: 1,
  target: '@ist/app',
  packages: [
    {
      npmName: '@ist/beta',
      version: '1.2.0',
      installer: 'npm',
      gitlabGroup: 'microwiseai',
      gitlabGroupId: 110834981,
      visibility: 'private',
      url: 'https://proxy.example/npm/',
      source: 'gitlab',
      edges: ['@ist/app'],
      isDirect: true,
      // clone-lineage — MUST be shed:
      commitSha: 'deadbeef',
      ref: 'refs/tags/v1.2.0',
      cloneUrl: 'git@gitlab.example.com:microwiseai/beta.git',
      provenance: 'clone',
      memberType: 'developer',
      id: 42,
    },
    {
      npmName: '@ext/lib',
      version: '2.4.1',
      visibility: 'public',
      edges: ['@ist/app', '@ist/beta'],
    },
  ],
};

const entry = <T extends { name: string }>(lock: { packages: readonly T[] }, name: string): T =>
  lock.packages.find((p) => p.name === name)!;

describe('migrateLock — §A-1 mapping', () => {
  it('maps legacy fields into a canonical, reader-valid LockfileV2', () => {
    const lock = migrateLock(LEGACY, { manifestDigest: 'sha256:abc', generatedFor: '@ist/app@0.1.0' });
    expect(isLockfileV2(lock)).toBe(true);
    expect(lock.lockfileVersion).toBe(2);
    expect(lock.generatedFor).toBe('@ist/app@0.1.0');
    expect(lock.manifestDigest).toBe('sha256:abc');

    const beta = entry(lock, '@ist/beta');
    expect(beta.version).toBe('1.2.0');
    expect(beta.installer).toBe('npm');
    expect(beta.group).toBe('microwiseai'); // gitlabGroup → group
    expect(beta.url).toBe('https://proxy.example/npm/');
    expect(beta.resolvedFrom).toBe('gitlab-registry'); // source 'gitlab'
    expect(beta.accessTier).toBe('authenticated'); // visibility private → authenticated
    expect(beta.isDirect).toBe(true);
    expect(beta.requestedBy).toEqual(['@ist/app']); // edges → requestedBy
    expect((beta as { gitlabGroupId?: number }).gitlabGroupId).toBe(110834981);
  });

  it('sheds clone-lineage fields (commitSha/ref/cloneUrl/provenance/memberType/id)', () => {
    const lock = migrateLock(LEGACY, { manifestDigest: 'sha256:abc', generatedFor: '@ist/app@0.1.0' });
    const beta = entry(lock, '@ist/beta') as unknown as Record<string, unknown>;
    for (const shed of ['commitSha', 'ref', 'cloneUrl', 'provenance', 'memberType', 'id']) {
      expect(shed in beta).toBe(false);
    }
  });

  it('public entry → npmjs-public + group null; visibility public → accessTier public', () => {
    const lock = migrateLock(LEGACY, { manifestDigest: 'sha256:abc', generatedFor: '@ist/app@0.1.0' });
    const lib = entry(lock, '@ext/lib');
    expect(lib.resolvedFrom).toBe('npmjs-public');
    expect(lib.group).toBeNull();
    expect(lib.accessTier).toBe('public');
    expect(lib.requestedBy).toEqual(['@ist/app', '@ist/beta']);
    expect('gitlabGroupId' in (lib as object)).toBe(false); // no groupId → omitted
  });
});

describe('migrateLock — canonical + determinism', () => {
  it('2x runs serialize to byte-identical canonical strings', () => {
    const a = serializeLock(migrateLock(LEGACY, { manifestDigest: 'sha256:abc', generatedFor: '@ist/app@0.1.0' }));
    const b = serializeLock(migrateLock(LEGACY, { manifestDigest: 'sha256:abc', generatedFor: '@ist/app@0.1.0' }));
    expect(a).toBe(b);
    // round-trips through the frozen reader.
    expect(() => parseLock(a)).not.toThrow();
  });

  it('accepts a JSON string input', () => {
    const lock = migrateLock(JSON.stringify(LEGACY), { manifestDigest: 'sha256:abc', generatedFor: '@ist/app@0.1.0' });
    expect(entry(lock, '@ist/beta').version).toBe('1.2.0');
  });

  it('accepts a name→entry record for `packages`', () => {
    const asRecord = {
      target: '@ist/app',
      version: '0.1.0',
      packages: { '@ext/lib': { npmName: '@ext/lib', version: '2.4.1', visibility: 'public' } },
    };
    const lock = migrateLock(asRecord, { manifestDigest: 'sha256:abc' });
    expect(lock.generatedFor).toBe('@ist/app@0.1.0'); // derived from target+version
    expect(entry(lock, '@ext/lib').version).toBe('2.4.1');
  });

  it('derives generatedFor from legacy target + version when not provided', () => {
    const legacy = { target: '@ist/app', version: '0.9.9', packages: [{ npmName: '@ext/lib', version: '2.4.1', visibility: 'public' }] };
    const lock = migrateLock(legacy, { manifestDigest: 'sha256:abc' });
    expect(lock.generatedFor).toBe('@ist/app@0.9.9');
  });
});

describe('migrateLock — fail-loud', () => {
  it('throws when manifestDigest cannot be resolved', () => {
    expect(() => migrateLock(LEGACY, { generatedFor: '@ist/app@0.1.0' })).toThrow(/manifestDigest/);
  });

  it('throws on an unidentified entry (no name/version)', () => {
    const bad = { target: '@ist/app', version: '0.1.0', packages: [{ visibility: 'public' }] };
    expect(() => migrateLock(bad, { manifestDigest: 'sha256:abc' })).toThrow(/missing a name\/version/);
  });

  it('throws on an empty packages set', () => {
    expect(() => migrateLock({ packages: [] }, { manifestDigest: 'sha256:abc', generatedFor: 'x@1' })).toThrow(/no packages/);
  });

  it('propagates writeLock fail-loud: a non-public entry without a url', () => {
    const bad = {
      target: '@ist/app',
      version: '0.1.0',
      packages: [{ npmName: '@ist/beta', version: '1.0.0', gitlabGroup: 'microwiseai', visibility: 'private' }],
    };
    // source derives to 'gitlab' (gitlabGroup present) but no url → writeLock rejects.
    expect(() => migrateLock(bad, { manifestDigest: 'sha256:abc' })).toThrow(/non-public origin requires a non-empty url/);
  });
});

/**
 * A REAL `@mwd/lock` v1 `ResolvedLock` (types.ts: { lockVersion:1, kind, source,
 * members: Member[], edges: [dependentId, dependencyId][] }). This is the shape
 * glpkg feeds v1→v2. Members carry NO registry url of their own — the private
 * install url is sourced from `source.registry[scope].url` (registry routing);
 * `requestedBy` is recomposed from the TOP-LEVEL edge graph (nodes = Member.id);
 * and every clone-lineage field (id/repoCoordinate/commitSha/ref/memberType/
 * provenance) is SHED.
 */
const REAL_V1 = {
  lockVersion: 1,
  kind: 'resolved-lock',
  source: {
    manifest: '@ist/app',
    manifestVersion: '0.1.0',
    // scope→{group,url?} table — the ONLY home of a member's npm registry url.
    registry: { '@ist': { group: 'microwiseai', url: 'https://proxy.example/npm/' } },
    derivedFrom: 'manifest',
  },
  resolvedAt: '2026-08-21T00:00:00.000Z',
  members: [
    {
      id: 'ist.app', // dot-identity (SHED)
      npmName: '@ist/app',
      gitlabGroup: 'microwiseai',
      gitlabGroupId: 110834981,
      repoCoordinate: { cloneUrl: 'git@gitlab.example.com:microwiseai/app.git', projectPath: 'microwiseai/app', projectId: 501 }, // SHED
      visibility: 'private',
      version: '0.1.0',
      commitSha: 'aaaa1111', // SHED
      ref: { branch: null, tag: 'v0.1.0', sha: 'aaaa1111', dirty: false }, // SHED
      memberType: 'app/worker', // SHED
      installer: 'glpkg', // core-known → preserved
      provenance: 'manifest-repository', // SHED
    },
    {
      id: 'ist.beta',
      npmName: '@ist/beta',
      gitlabGroup: 'microwiseai',
      gitlabGroupId: 110834981,
      repoCoordinate: { cloneUrl: 'git@gitlab.example.com:microwiseai/beta.git', projectPath: 'microwiseai/beta', projectId: 555 }, // SHED
      visibility: 'private',
      version: '1.2.0',
      commitSha: 'deadbeef', // SHED
      ref: { branch: null, tag: 'v1.2.0', sha: 'deadbeef', dirty: false }, // SHED
      memberType: 'npm-lib', // SHED
      installer: 'npm-proxy', // adapter value → mapped to 'npm'
      provenance: 'gitlab-api', // SHED
    },
    {
      id: 'ext.lib',
      npmName: '@ext/lib',
      gitlabGroup: null,
      gitlabGroupId: null, // null → omitted (not a number)
      repoCoordinate: {},
      visibility: 'public',
      version: '2.4.1',
      commitSha: null,
      ref: { branch: 'main', tag: null, sha: null, dirty: false },
      memberType: 'npm-lib',
      installer: 'npm',
      provenance: null,
    },
  ],
  // [dependentId, dependencyId] — app→beta, app→lib, beta→lib.
  edges: [
    ['ist.app', 'ist.beta'],
    ['ist.app', 'ext.lib'],
    ['ist.beta', 'ext.lib'],
  ],
};

describe('migrateLock — real @mwd/lock v1 (members[]) — the glpkg v1→v2 path', () => {
  const opts = { manifestDigest: 'sha256:real', generatedFor: '@ist/app@0.1.0' };

  it('reads `members[]` (NOT packages) and emits a reader-valid LockfileV2', () => {
    const lock = migrateLock(REAL_V1, opts);
    expect(isLockfileV2(lock)).toBe(true);
    expect(lock.lockfileVersion).toBe(2);
    expect(lock.packages).toHaveLength(3); // all three members migrated (was: 0 — the bug)
  });

  it('maps a private member: gitlabGroup/gitlabGroupId/visibility + registry-sourced url', () => {
    const lock = migrateLock(REAL_V1, opts);
    const beta = entry(lock, '@ist/beta');
    expect(beta.version).toBe('1.2.0');
    expect(beta.group).toBe('microwiseai'); // gitlabGroup → group
    expect(beta.url).toBe('https://proxy.example/npm/'); // sourced from source.registry['@ist'].url
    expect(beta.resolvedFrom).toBe('gitlab-registry');
    expect(beta.accessTier).toBe('authenticated'); // visibility private → authenticated
    expect((beta as { gitlabGroupId?: number }).gitlabGroupId).toBe(110834981);
    expect(beta.installer).toBe('npm'); // 'npm-proxy' (adapter) → default 'npm'
  });

  it('sheds ALL clone-lineage fields (id/repoCoordinate/commitSha/ref/memberType/provenance)', () => {
    const lock = migrateLock(REAL_V1, opts);
    const beta = entry(lock, '@ist/beta') as unknown as Record<string, unknown>;
    for (const shed of ['id', 'repoCoordinate', 'commitSha', 'ref', 'memberType', 'provenance', 'cloneUrl', 'visibility', 'npmName', 'gitlabGroup']) {
      expect(shed in beta).toBe(false);
    }
  });

  it('recomposes requestedBy from the TOP-LEVEL edge graph (id → npm name)', () => {
    const lock = migrateLock(REAL_V1, opts);
    expect(entry(lock, '@ist/beta').requestedBy).toEqual(['@ist/app']); // app→beta
    expect(entry(lock, '@ext/lib').requestedBy).toEqual(['@ist/app', '@ist/beta']); // app→lib, beta→lib (sorted)
    expect(entry(lock, '@ist/app').requestedBy).toEqual([]); // root — nothing depends on it
  });

  it('public member → npmjs-public + group null + accessTier public; groupId omitted', () => {
    const lock = migrateLock(REAL_V1, opts);
    const lib = entry(lock, '@ext/lib');
    expect(lib.resolvedFrom).toBe('npmjs-public');
    expect(lib.group).toBeNull();
    expect(lib.accessTier).toBe('public');
    expect('gitlabGroupId' in (lib as object)).toBe(false); // null groupId → omitted
  });

  it('preserves a core-known installer (glpkg) while mapping adapter values', () => {
    const lock = migrateLock(REAL_V1, opts);
    expect(entry(lock, '@ist/app').installer).toBe('glpkg'); // known → kept
    expect((entry(lock, '@ist/app') as { gitlabGroupId?: number }).gitlabGroupId).toBe(110834981);
  });

  it('is deterministic + accepts the JSON-string form of a v1 lock', () => {
    const a = serializeLock(migrateLock(REAL_V1, opts));
    const b = serializeLock(migrateLock(JSON.stringify(REAL_V1), opts));
    expect(a).toBe(b);
    expect(() => parseLock(a)).not.toThrow();
  });

  it('prefers `members` over `packages` when a lock carries both', () => {
    const both = {
      ...REAL_V1,
      // a decoy legacy `packages` that must be IGNORED in favor of members.
      packages: [{ npmName: '@decoy/pkg', version: '9.9.9', visibility: 'public' }],
    };
    const lock = migrateLock(both, opts);
    expect(lock.packages.map((p) => p.name)).not.toContain('@decoy/pkg');
    expect(lock.packages).toHaveLength(3);
  });
});

describe('migrateLock — regression: distkit-legacy packages[] path still passes', () => {
  it('the legacy packages[] LEGACY fixture migrates identically (no regression)', () => {
    const lock = migrateLock(LEGACY, { manifestDigest: 'sha256:abc', generatedFor: '@ist/app@0.1.0' });
    expect(isLockfileV2(lock)).toBe(true);
    const beta = entry(lock, '@ist/beta');
    expect(beta.group).toBe('microwiseai');
    expect(beta.url).toBe('https://proxy.example/npm/'); // per-entry url (legacy) still honored
    expect(beta.requestedBy).toEqual(['@ist/app']); // per-entry edges (legacy) still honored
  });
});
