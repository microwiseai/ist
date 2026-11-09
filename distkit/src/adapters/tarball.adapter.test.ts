/**
 * Tarball adapter: deterministic digest + round-trip extraction by a real `tar`.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DeterministicTarballAdapter, TarballPathError, buildTarball } from './tarball.js';
import type { TarballFile } from '../ports.js';

const enc = new TextEncoder();
const files: TarballFile[] = [
  { path: 'snapshot.json', content: enc.encode('{\n  "version": "1.2.3"\n}\n') },
  { path: 'distkit.lock.json', content: enc.encode('{"lockfileVersion":2}') },
];

let hasTar = false;
beforeAll(() => {
  hasTar = spawnSync('tar', ['--version']).status === 0;
});

const tmpdirs: string[] = [];
afterEach(() => {
  for (const d of tmpdirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('DeterministicTarballAdapter', () => {
  it('produces a byte-identical tarball + digest across runs (deterministic)', () => {
    const a = buildTarball({ files });
    const b = buildTarball({ files });
    expect(a.digest).toBe(b.digest);
    expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(true);
    expect(a.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('is independent of input file order (sorted internally)', () => {
    const a = buildTarball({ files });
    const b = buildTarball({ files: [...files].reverse() });
    expect(a.digest).toBe(b.digest);
  });

  it('changes the digest when content changes', () => {
    const a = buildTarball({ files });
    const changed: TarballFile[] = [
      { path: 'snapshot.json', content: enc.encode('{\n  "version": "1.2.4"\n}\n') },
      files[1],
    ];
    const b = buildTarball({ files: changed });
    expect(a.digest).not.toBe(b.digest);
  });

  it('round-trips: a standard `tar` extracts the exact original bytes', () => {
    if (!hasTar) return; // environment without `tar` — determinism tests still cover the rest.
    const dir = mkdtempSync(join(tmpdir(), 'distkit-tar-'));
    tmpdirs.push(dir);
    const tgz = join(dir, 'artifact.tgz');
    const built = new DeterministicTarballAdapter().build({ files });
    writeFileSync(tgz, Buffer.from(built.bytes));

    const out = join(dir, 'out');
    execFileSync('mkdir', ['-p', out]);
    execFileSync('tar', ['-xzf', tgz, '-C', out]);

    for (const f of files) {
      const got = readFileSync(join(out, f.path));
      expect(got.equals(Buffer.from(f.content))).toBe(true);
    }
  });
});

describe('buildTarball path safety', () => {
  const mk = (p: string) => () => buildTarball({ files: [{ path: p, content: enc.encode('x') }] });

  // QA-measured traversal cases — every one MUST throw before any byte is emitted.
  it('rejects a "../" traversal path (../evil.txt)', () => {
    expect(mk('../evil.txt')).toThrow(TarballPathError);
  });
  it('rejects an absolute path (/abs/evil.txt)', () => {
    expect(mk('/abs/evil.txt')).toThrow(TarballPathError);
  });
  it('rejects an embedded ".." traversal path (a/../../evil)', () => {
    expect(mk('a/../../evil')).toThrow(TarballPathError);
  });

  it('rejects backslashes, NUL, "." segments, and drive letters', () => {
    expect(mk('a\\b')).toThrow(TarballPathError);
    expect(mk('a\0b')).toThrow(TarballPathError);
    expect(mk('a/./b')).toThrow(TarballPathError);
    expect(mk('C:\\x')).toThrow(TarballPathError);
    expect(mk('a//b')).toThrow(TarballPathError);
  });

  it('accepts a normal relative path', () => {
    expect(mk('pkg/snapshot.json')).not.toThrow();
  });

  it('throws when a (valid) path exceeds the 100-byte ustar name limit', () => {
    const longPath = 'a/'.repeat(60) + 'file'; // 124 bytes, all-relative, no ".."
    expect(longPath.length).toBeGreaterThan(100);
    expect(mk(longPath)).toThrow(RangeError);
  });
});
