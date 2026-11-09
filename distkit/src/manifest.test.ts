/**
 * Authored-manifest I/O + discovery (ADR 0002, N2).
 *
 * Proves the authored tier mirrors the lock I/O contract:
 *   - a valid manifest round-trips (write -> read identity),
 *   - an invalid manifest fails loud (parse + isDistkitManifest),
 *   - canonical serialization is deterministic (2x == same bytes) AND feeds the
 *     SAME digest the lock reader binds against (manifestDigest binding),
 *   - discovery walks UP and returns the MOST-SPECIFIC (nearest) manifest.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DistkitManifest } from '@microwiseai/distkit-schema';
import { computeManifestDigest } from './serialize.js';
import { verifyAgainstManifest } from './reader.js';
import type { LockfileV2 } from '@microwiseai/distkit-schema';
import {
  MANIFEST_FILENAME,
  serializeManifest,
  parseManifest,
  readManifest,
  writeManifest,
  findManifestPath,
  discoverManifest,
} from './manifest.js';

/** A representative, fully-populated valid manifest (ADR 0002 sketch). */
const VALID: DistkitManifest = {
  manifestVersion: 1,
  target: '@ist/beta',
  ecosystemDefault: 'npm',
  registry: {
    '@ist': { group: 'microwiseai', url: 'https://gitlab.example/api/v4/', ecosystem: 'npm' },
  },
  accessTier: 'public',
  packageOrigins: [
    { scope: '@ist', name: 'beta', group: 'microwiseai', ecosystem: 'npm', resolvedFromIntent: 'proxy' },
  ],
};

/** A minimal valid manifest (only required fields). */
const MINIMAL: DistkitManifest = {
  manifestVersion: 1,
  target: '@ist/min',
  registry: {},
};

// Track temp dirs for cleanup.
const tmpDirs: string[] = [];
function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'distkit-manifest-'));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

describe('serializeManifest — deterministic canonical form', () => {
  it('is stable regardless of input key order (byte-identical)', () => {
    // Same logical manifest, keys authored in a different order.
    const reordered: DistkitManifest = {
      registry: {
        '@ist': { ecosystem: 'npm', url: 'https://gitlab.example/api/v4/', group: 'microwiseai' },
      },
      accessTier: 'public',
      target: '@ist/beta',
      packageOrigins: [
        { resolvedFromIntent: 'proxy', name: 'beta', ecosystem: 'npm', group: 'microwiseai', scope: '@ist' },
      ],
      ecosystemDefault: 'npm',
      manifestVersion: 1,
    };
    expect(serializeManifest(reordered)).toBe(serializeManifest(VALID));
  });

  it('emits pretty JSON terminated with exactly one trailing newline', () => {
    const text = serializeManifest(VALID);
    expect(text.endsWith('}\n')).toBe(true);
    expect(text.endsWith('}\n\n')).toBe(false);
    expect(text).toContain('\n  "manifestVersion": 1'); // 2-space indent
  });
});

describe('parseManifest — fail-loud validation', () => {
  it('accepts a valid manifest object', () => {
    expect(parseManifest(VALID)).toEqual(VALID);
    expect(parseManifest(MINIMAL)).toEqual(MINIMAL);
  });

  it('accepts a valid manifest JSON string', () => {
    expect(parseManifest(serializeManifest(VALID))).toEqual(VALID);
  });

  it('throws on non-JSON text', () => {
    expect(() => parseManifest('{ not json')).toThrow(/not valid JSON/);
  });

  it('throws on a structurally-invalid manifest (wrong manifestVersion)', () => {
    expect(() => parseManifest({ ...VALID, manifestVersion: 2 })).toThrow(/not a valid distkit manifest/);
  });

  it('throws when a required field is missing (no target)', () => {
    const { target: _drop, ...noTarget } = VALID;
    expect(() => parseManifest(noTarget)).toThrow(/not a valid distkit manifest/);
  });

  it('throws on an invalid nested field (bad accessTier / bad packageOrigin)', () => {
    expect(() => parseManifest({ ...VALID, accessTier: 'premium' })).toThrow(/not a valid distkit manifest/);
    expect(() => parseManifest({ ...VALID, packageOrigins: [{ scope: '@ist' }] })).toThrow(
      /not a valid distkit manifest/,
    );
  });
});

describe('write -> read round-trip identity', () => {
  it('a manifest written then read back is deeply equal', () => {
    const dir = freshDir();
    const path = join(dir, MANIFEST_FILENAME);
    writeManifest(path, VALID);
    expect(readManifest(path)).toEqual(VALID);
  });

  it('the on-disk bytes equal serializeManifest (no reformatting drift)', () => {
    const dir = freshDir();
    const path = join(dir, MANIFEST_FILENAME);
    writeManifest(path, VALID);
    expect(readFileSync(path, 'utf8')).toBe(serializeManifest(VALID));
  });

  it('writeManifest refuses to persist an invalid manifest (fail-loud)', () => {
    const dir = freshDir();
    const path = join(dir, MANIFEST_FILENAME);
    // Cast through unknown to force an invalid value past the type system.
    expect(() => writeManifest(path, { manifestVersion: 9 } as unknown as DistkitManifest)).toThrow(
      /not a valid distkit manifest/,
    );
  });

  it('readManifest throws a clear error for a missing file', () => {
    const dir = freshDir();
    expect(() => readManifest(join(dir, 'nope.json'))).toThrow(/cannot read manifest/);
  });
});

describe('digest determinism + manifestDigest binding (ADR 0002 §D2)', () => {
  it('computeManifestDigest is stable across 2 serializations (same bytes -> same digest)', () => {
    const a = computeManifestDigest(serializeManifest(VALID));
    const b = computeManifestDigest(serializeManifest(VALID));
    expect(a).toBe(b);
    expect(a).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('the pretty on-disk form feeds the SAME digest as the in-memory object', () => {
    // This is the binding guarantee: a lock generated for the object is verified
    // by the reader against the serialized/read-back manifest with no mismatch.
    const fromObject = computeManifestDigest(VALID as unknown as Record<string, unknown>);
    const fromSerialized = computeManifestDigest(serializeManifest(VALID));
    const dir = freshDir();
    const path = join(dir, MANIFEST_FILENAME);
    writeManifest(path, VALID);
    const fromReadBack = computeManifestDigest(readManifest(path) as unknown as Record<string, unknown>);
    expect(fromSerialized).toBe(fromObject);
    expect(fromReadBack).toBe(fromObject);
  });

  it('a lock bound to this manifest verifies via reader.verifyAgainstManifest', () => {
    const dir = freshDir();
    const path = join(dir, MANIFEST_FILENAME);
    writeManifest(path, VALID);
    const readBack = readManifest(path);
    // A minimal lock whose manifestDigest is bound to the written manifest.
    const lock = {
      lockfileVersion: 2,
      generatedFor: '@ist/beta@0.1.0',
      manifestDigest: computeManifestDigest(serializeManifest(VALID)),
      packages: [],
    } as unknown as LockfileV2;
    // Reader recomputes the digest off the read-back manifest — must match.
    expect(() => verifyAgainstManifest(lock, readBack as unknown as Record<string, unknown>)).not.toThrow();
    // And a DIFFERENT manifest fails the binding.
    expect(() =>
      verifyAgainstManifest(lock, { ...readBack, target: '@ist/other' } as unknown as Record<string, unknown>),
    ).toThrow(/manifest digest mismatch/);
  });
});

describe('discovery — upward search, most-specific wins', () => {
  it('finds a manifest in the start directory itself', () => {
    const dir = freshDir();
    const path = join(dir, MANIFEST_FILENAME);
    writeManifest(path, VALID);
    expect(findManifestPath(dir)).toBe(path);
  });

  it('walks UP to an ancestor when the start dir has none', () => {
    const root = freshDir();
    const rootManifest = join(root, MANIFEST_FILENAME);
    writeManifest(rootManifest, VALID);
    const nested = join(root, 'a', 'b', 'c');
    mkdirSync(nested, { recursive: true });
    expect(findManifestPath(nested)).toBe(rootManifest);
  });

  it('returns the MOST-SPECIFIC (nearest) manifest when several ancestors have one', () => {
    const root = freshDir();
    writeManifest(join(root, MANIFEST_FILENAME), { ...VALID, target: '@ist/root' });
    const mid = join(root, 'pkg');
    mkdirSync(mid, { recursive: true });
    const midManifest = join(mid, MANIFEST_FILENAME);
    writeManifest(midManifest, { ...VALID, target: '@ist/pkg' });
    const deep = join(mid, 'src', 'inner');
    mkdirSync(deep, { recursive: true });
    // nearest enclosing manifest is `mid`'s, not `root`'s.
    expect(findManifestPath(deep)).toBe(midManifest);
    expect(discoverManifest(deep)?.manifest.target).toBe('@ist/pkg');
  });

  it('returns null when no manifest exists up to the boundary', () => {
    const dir = freshDir();
    const nested = join(dir, 'x', 'y');
    mkdirSync(nested, { recursive: true });
    // stopAt confines the walk so we do not climb out to a real ancestor manifest.
    expect(findManifestPath(nested, { stopAt: dir })).toBeNull();
    expect(discoverManifest(nested, { stopAt: dir })).toBeNull();
  });

  it('ignores a DIRECTORY that happens to be named like the manifest', () => {
    const dir = freshDir();
    mkdirSync(join(dir, MANIFEST_FILENAME)); // a dir, not a file
    expect(findManifestPath(dir, { stopAt: dir })).toBeNull();
  });
});
