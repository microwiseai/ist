/**
 * Lock v2 reader/writer tests.
 *
 * Coverage (P2 spec):
 *   (a) determinism — same inputs in different order -> identical serialization
 *   (b) round-trip — write -> serialize -> parse -> deep-equal
 *   (c) manifestDigest mismatch -> reject
 *   (d) malformed lockfile -> reject
 *   (e) two-axis fill — source npm->npmjs-public (group null / url npmjs),
 *       proxy->our-proxy, gitlab->gitlab-direct (sample ResolveFromFn injected)
 *   (f) multi-parent requestedBy dedupe + sort
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  NPMJS_PUBLIC_REGISTRY_URL,
  PYPI_PUBLIC_REGISTRY_URL,
  LOCKFILE_VERSION,
} from '@microwiseai/distkit-schema';
import type { ResolveFromFn } from '@microwiseai/distkit-schema';
import {
  writeLock,
  serializeLock,
  parseLock,
  verifyAgainstManifest,
  readLock,
  computeManifestDigest,
} from './index.js';
import type { ResolvedPackageInput } from './index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const manifestPath = join(__dirname, '..', 'tests', 'fixtures', 'manifest.json');
const manifestText = readFileSync(manifestPath, 'utf8');
const manifestObj = JSON.parse(manifestText) as Record<string, unknown>;
const manifestDigest = computeManifestDigest(manifestObj);

/**
 * Sample consumer-injected strategy: skit-style per-dep source axis.
 *   npm    -> npmjs-public  (npmjs-native; group N/A, url = npmjs)
 *   proxy  -> our-proxy
 *   gitlab -> gitlab-direct
 */
const sampleResolveFrom: ResolveFromFn = (_name, source) =>
  source === 'npm' ? 'npmjs-public' : source === 'proxy' ? 'our-proxy' : 'gitlab-direct';

function baseInput(over: Partial<ResolvedPackageInput> = {}): ResolvedPackageInput {
  return {
    name: '@ist/loggable-cli',
    version: '0.1.16',
    installer: 'npm',
    source: 'proxy',
    group: 'microwiseai',
    url: 'https://registry-proxy.example.workers.dev/',
    installTarget: 'cli-global',
    accessTier: 'public',
    isDirect: true,
    requestedBy: ['@ist/beta'],
    ...over,
  };
}

/** A representative closure exercising all three resolvedFrom origins. */
function sampleInputs(): ResolvedPackageInput[] {
  return [
    baseInput({
      name: '@ist/loggable-cli',
      version: '0.1.16',
      source: 'proxy',
      requestedBy: ['@ist/beta'],
    }),
    baseInput({
      name: '@glpkg/cli',
      version: '1.4.0',
      source: 'npm',
      isDirect: false,
      requestedBy: ['@microwiseai/skit', '@ist/beta'],
    }),
    baseInput({
      name: '@ist/private-lib',
      version: '2.0.0',
      source: 'gitlab',
      isDirect: false,
      requestedBy: ['@ist/loggable-cli'],
    }),
  ];
}

const writeOpts = {
  generatedFor: '@ist/beta@0.1.4',
  manifestDigest,
  resolveFrom: sampleResolveFrom,
};

describe('(a) determinism', () => {
  it('same inputs in different order -> byte-identical serialization', () => {
    const forward = sampleInputs();
    const reversed = [...forward].reverse();

    const lockA = writeLock(forward, writeOpts);
    const lockB = writeLock(reversed, writeOpts);

    expect(serializeLock(lockA)).toBe(serializeLock(lockB));
  });

  it('canonical serialization is stable regardless of object key order', () => {
    const lock = writeLock(sampleInputs(), writeOpts);
    // Rebuild the object with keys inserted in reverse order.
    const shuffled = {
      packages: lock.packages,
      manifestDigest: lock.manifestDigest,
      generatedFor: lock.generatedFor,
      lockfileVersion: lock.lockfileVersion,
    };
    expect(serializeLock(shuffled as typeof lock)).toBe(serializeLock(lock));
  });

  it('recursively sorts keys INSIDE each package entry (LOW-2)', () => {
    const lock = writeLock(sampleInputs(), writeOpts);
    // Rebuild every entry with its keys in a deliberately scrambled order.
    const scrambled = {
      ...lock,
      packages: lock.packages.map((p) => ({
        requestedBy: p.requestedBy,
        url: p.url,
        isDirect: p.isDirect,
        name: p.name,
        accessTier: p.accessTier,
        group: p.group,
        resolvedFrom: p.resolvedFrom,
        installTarget: p.installTarget,
        version: p.version,
        installer: p.installer,
      })),
    };
    expect(serializeLock(scrambled as typeof lock)).toBe(serializeLock(lock));
  });
});

describe('(b) round-trip', () => {
  it('write -> serialize -> parse -> deep-equal', () => {
    const lock = writeLock(sampleInputs(), writeOpts);
    const text = serializeLock(lock);
    const parsed = parseLock(text);
    expect(parsed).toEqual(lock);
    // re-serializing the parsed lock reproduces the same bytes.
    expect(serializeLock(parsed)).toBe(text);
  });

  it('parseLock returns a deeply-frozen lockfile', () => {
    const lock = parseLock(serializeLock(writeLock(sampleInputs(), writeOpts)));
    expect(Object.isFrozen(lock)).toBe(true);
    expect(Object.isFrozen(lock.packages)).toBe(true);
    expect(Object.isFrozen(lock.packages[0])).toBe(true);
    expect(Object.isFrozen(lock.packages[0].requestedBy)).toBe(true);
  });
});

describe('(c) manifestDigest mismatch', () => {
  it('verifyAgainstManifest passes for the matching manifest', () => {
    const lock = writeLock(sampleInputs(), writeOpts);
    expect(() => verifyAgainstManifest(lock, manifestObj)).not.toThrow();
    // string form (whitespace/key-order-independent) also verifies.
    expect(() => verifyAgainstManifest(lock, manifestText)).not.toThrow();
  });

  it('rejects a manifest whose digest differs', () => {
    const lock = writeLock(sampleInputs(), writeOpts);
    const tampered = { ...manifestObj, version: '9.9.9' };
    expect(() => verifyAgainstManifest(lock, tampered)).toThrow(/digest mismatch/);
  });
});

describe('(d) malformed lockfile', () => {
  it('rejects non-JSON text', () => {
    expect(() => parseLock('{ not json')).toThrow(/not valid JSON/);
  });

  it('rejects a wrong lockfileVersion', () => {
    const lock = writeLock(sampleInputs(), writeOpts);
    const bad = { ...lock, lockfileVersion: 1 };
    expect(() => parseLock(bad)).toThrow(/not a valid lockfile v2/);
  });

  it('rejects a bad union value', () => {
    const lock = writeLock(sampleInputs(), writeOpts);
    const bad = {
      ...lock,
      packages: [{ ...lock.packages[0], installer: 'yarn' }],
    };
    expect(() => parseLock(bad)).toThrow(/not a valid lockfile v2/);
  });

  it('rejects a violated npmjs-public invariant (non-null group)', () => {
    const lock = writeLock(sampleInputs(), writeOpts);
    const npmjsEntry = lock.packages.find((p) => p.resolvedFrom === 'npmjs-public')!;
    const bad = {
      ...lock,
      packages: [{ ...npmjsEntry, group: 'microwiseai' }],
    };
    expect(() => parseLock(bad)).toThrow(/not a valid lockfile v2/);
  });

  // L3 (reader-side pypi-public invariant, symmetric to npmjs — 0.2.2/M2).
  it('L3: rejects a violated pypi-public invariant (non-null group)', () => {
    const lock = writeLock([baseInput({ name: '@py/tool', url: undefined, group: undefined })], {
      ...writeOpts,
      resolveFrom: () => 'pypi-public',
    });
    const bad = { ...lock, packages: [{ ...lock.packages[0], group: 'pygroup' }] };
    expect(() => parseLock(bad)).toThrow(/not a valid lockfile v2/);
  });

  it('L3: rejects a pypi-public entry pointing at a non-canonical (private) url', () => {
    const lock = writeLock([baseInput({ name: '@py/tool', url: undefined, group: undefined })], {
      ...writeOpts,
      resolveFrom: () => 'pypi-public',
    });
    const bad = {
      ...lock,
      packages: [{ ...lock.packages[0], url: 'https://gitlab.example/pypi/simple/' }],
    };
    expect(() => parseLock(bad)).toThrow(/not a valid lockfile v2/);
  });
});

describe('(e) two-axis fill via injected ResolveFromFn', () => {
  it('source=npm -> npmjs-public with group null and npmjs url', () => {
    const lock = writeLock(
      [baseInput({ name: '@glpkg/cli', source: 'npm', group: 'ignored', url: 'https://ignored/' })],
      writeOpts,
    );
    const e = lock.packages[0];
    expect(e.resolvedFrom).toBe('npmjs-public');
    expect(e.group).toBeNull();
    expect(e.url).toBe(NPMJS_PUBLIC_REGISTRY_URL);
  });

  it('L2: source pypi-public -> group null + PyPI url, round-trips symmetric to npmjs', () => {
    const resolveFrom: ResolveFromFn = () => 'pypi-public';
    const lock = writeLock(
      [baseInput({ name: '@py/tool', installer: 'pip', group: 'ignored', url: 'https://ignored/' })],
      { ...writeOpts, resolveFrom },
    );
    const e = lock.packages[0];
    expect(e.resolvedFrom).toBe('pypi-public');
    expect(e.group).toBeNull();
    expect(e.url).toBe(PYPI_PUBLIC_REGISTRY_URL);
    // round-trip: write -> serialize -> parse -> deep-equal (no asymmetry vs npmjs).
    expect(parseLock(JSON.parse(serializeLock(lock)))).toEqual(lock);
  });

  it('source=proxy -> our-proxy keeping caller group/url', () => {
    const lock = writeLock([baseInput({ source: 'proxy' })], writeOpts);
    const e = lock.packages[0];
    expect(e.resolvedFrom).toBe('our-proxy');
    expect(e.group).toBe('microwiseai');
    expect(e.url).toBe('https://registry-proxy.example.workers.dev/');
  });

  it('source=gitlab -> gitlab-direct keeping caller group/url', () => {
    const lock = writeLock([baseInput({ source: 'gitlab' })], writeOpts);
    const e = lock.packages[0];
    expect(e.resolvedFrom).toBe('gitlab-direct');
    expect(e.group).toBe('microwiseai');
    expect(e.url).toBe('https://registry-proxy.example.workers.dev/');
  });

  it('lockfileVersion is the SSOT constant', () => {
    const lock = writeLock(sampleInputs(), writeOpts);
    expect(lock.lockfileVersion).toBe(LOCKFILE_VERSION);
  });
});

describe('(f) multi-parent requestedBy dedupe + sort', () => {
  it('dedupes and sorts parent names', () => {
    const lock = writeLock(
      [
        baseInput({
          name: '@glpkg/cli',
          source: 'npm',
          requestedBy: ['@microwiseai/skit', '@ist/beta', '@ist/beta', '@microwiseai/skit'],
        }),
      ],
      writeOpts,
    );
    expect(lock.packages[0].requestedBy).toEqual(['@ist/beta', '@microwiseai/skit']);
  });

  it('does not mutate the caller-supplied requestedBy array', () => {
    const requestedBy = ['@z/pkg', '@a/pkg', '@z/pkg'];
    writeLock([baseInput({ requestedBy })], writeOpts);
    expect(requestedBy).toEqual(['@z/pkg', '@a/pkg', '@z/pkg']);
  });
});

describe('(HIGH) non-npmjs origin url guard', () => {
  it('throws when our-proxy origin has an omitted url', () => {
    expect(() =>
      writeLock([baseInput({ source: 'proxy', url: undefined })], writeOpts),
    ).toThrow(/non-public origin requires a non-empty url/);
  });

  it('throws when gitlab-direct origin has an empty-string url', () => {
    expect(() =>
      writeLock([baseInput({ source: 'gitlab', url: '' })], writeOpts),
    ).toThrow(/non-public origin requires a non-empty url/);
  });

  it('error message includes package name and resolvedFrom', () => {
    expect(() =>
      writeLock(
        [baseInput({ name: '@ist/needs-url', source: 'proxy', url: undefined })],
        writeOpts,
      ),
    ).toThrow(/@ist\/needs-url.*our-proxy/);
  });

  it('npmjs-public tolerates an omitted url (helper forces npmjs)', () => {
    const lock = writeLock(
      [baseInput({ name: '@glpkg/cli', source: 'npm', url: undefined, group: undefined })],
      writeOpts,
    );
    expect(lock.packages[0].url).toBe(NPMJS_PUBLIC_REGISTRY_URL);
    expect(lock.packages[0].group).toBeNull();
  });
});

describe('(MED) merge inputs sharing (name, version)', () => {
  it('merges multi-parent duplicates into one entry with unioned requestedBy', () => {
    const lock = writeLock(
      [
        baseInput({
          name: '@glpkg/cli',
          version: '1.4.0',
          source: 'npm',
          isDirect: false,
          requestedBy: ['@ist/beta'],
        }),
        baseInput({
          name: '@glpkg/cli',
          version: '1.4.0',
          source: 'npm',
          isDirect: false,
          requestedBy: ['@microwiseai/skit'],
        }),
      ],
      writeOpts,
    );
    const entries = lock.packages.filter((p) => p.name === '@glpkg/cli');
    expect(entries).toHaveLength(1);
    expect(entries[0].requestedBy).toEqual(['@ist/beta', '@microwiseai/skit']);
  });

  it('throws on ambiguous resolution when an identity field conflicts', () => {
    expect(() =>
      writeLock(
        [
          baseInput({
            name: '@ist/lib',
            version: '1.0.0',
            source: 'proxy',
            installTarget: 'cli-global',
          }),
          baseInput({
            name: '@ist/lib',
            version: '1.0.0',
            source: 'proxy',
            installTarget: 'project-local', // conflicting identity field
          }),
        ],
        writeOpts,
      ),
    ).toThrow(/ambiguous resolution for "@ist\/lib@1.0.0".*installTarget/);
  });

  it('detects conflict on derived resolvedFrom (differing source, same name@version)', () => {
    expect(() =>
      writeLock(
        [
          baseInput({ name: '@ist/lib', version: '1.0.0', source: 'proxy' }),
          baseInput({ name: '@ist/lib', version: '1.0.0', source: 'gitlab' }),
        ],
        writeOpts,
      ),
    ).toThrow(/ambiguous resolution.*resolvedFrom/);
  });

  // ADR0005 §A (L1): gitlabGroupId is an OPTIONAL identity field — compared present-only.
  it('detects conflict when two inputs author DIFFERING gitlabGroupId (both present)', () => {
    expect(() =>
      writeLock(
        [
          baseInput({ name: '@ist/lib', version: '1.0.0', gitlabGroupId: 111 }),
          baseInput({ name: '@ist/lib', version: '1.0.0', gitlabGroupId: 222 }),
        ],
        writeOpts,
      ),
    ).toThrow(/ambiguous resolution for "@ist\/lib@1.0.0".*gitlabGroupId/);
  });

  it('does NOT conflict on a present/absent gitlabGroupId pair (additive, no regression)', () => {
    const lock = writeLock(
      [
        baseInput({ name: '@ist/lib', version: '1.0.0', gitlabGroupId: 333 }),
        baseInput({ name: '@ist/lib', version: '1.0.0' }), // no authored gid
      ],
      writeOpts,
    );
    // merges into ONE entry (first-seen wins; requestedBy unioned) — no throw.
    const merged = lock.packages.filter((p) => p.name === '@ist/lib');
    expect(merged).toHaveLength(1);
  });

  it('does NOT conflict when both inputs author the SAME gitlabGroupId', () => {
    expect(() =>
      writeLock(
        [
          baseInput({ name: '@ist/lib', version: '1.0.0', gitlabGroupId: 444 }),
          baseInput({ name: '@ist/lib', version: '1.0.0', gitlabGroupId: 444 }),
        ],
        writeOpts,
      ),
    ).not.toThrow();
  });
});

describe('(LOW-1) parseLock does not mutate a caller object', () => {
  it('leaves the caller-supplied object non-frozen', () => {
    const lock = writeLock(sampleInputs(), writeOpts);
    const plain = JSON.parse(serializeLock(lock)) as typeof lock;
    const parsed = parseLock(plain);
    // returned lock is frozen...
    expect(Object.isFrozen(parsed)).toBe(true);
    // ...but the caller's original object graph is untouched.
    expect(Object.isFrozen(plain)).toBe(false);
    expect(Object.isFrozen(plain.packages)).toBe(false);
    expect(Object.isFrozen(plain.packages[0])).toBe(false);
    // and it is a copy, not the same reference.
    expect(parsed).not.toBe(plain);
  });
});

describe('(LOW-3) readLock convenience binding', () => {
  it('parses and verifies in one call for a matching manifest', () => {
    const lock = writeLock(sampleInputs(), writeOpts);
    const text = serializeLock(lock);
    const bound = readLock(text, manifestObj);
    expect(bound).toEqual(lock);
    expect(Object.isFrozen(bound)).toBe(true);
  });

  it('throws on manifest digest mismatch', () => {
    const lock = writeLock(sampleInputs(), writeOpts);
    const text = serializeLock(lock);
    expect(() => readLock(text, { ...manifestObj, version: '9.9.9' })).toThrow(
      /digest mismatch/,
    );
  });

  it('throws on an invalid lockfile before verifying', () => {
    expect(() => readLock('{ not json', manifestObj)).toThrow(/not valid JSON/);
  });
});

describe('(LOW-6) digest + writer input immutability', () => {
  it('computeManifestDigest throws on an invalid JSON string', () => {
    expect(() => computeManifestDigest('{ not json')).toThrow(/not valid JSON/);
  });

  it('writeLock does not mutate the input array or its elements', () => {
    const inputs = sampleInputs();
    const snapshot = JSON.parse(JSON.stringify(inputs));
    const len = inputs.length;
    writeLock(inputs, writeOpts);
    expect(inputs).toHaveLength(len);
    expect(JSON.parse(JSON.stringify(inputs))).toEqual(snapshot);
  });
});
