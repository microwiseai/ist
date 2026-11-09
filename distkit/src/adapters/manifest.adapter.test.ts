/**
 * Manifest write adapter (L1): version replacement preserving formatting.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FsManifestWriteAdapter,
  ManifestVersionFieldMissingError,
  replaceManifestVersion,
} from './manifest.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'distkit-manifest-'));
  dirs.push(d);
  return d;
}

describe('replaceManifestVersion (pure)', () => {
  it('replaces the first version value, preserving every other byte', () => {
    const src = '{\n  "name": "@ist/x",\n  "version": "1.0.0",\n  "deps": {}\n}\n';
    const out = replaceManifestVersion(src, '1.0.1');
    expect(out).toBe('{\n  "name": "@ist/x",\n  "version": "1.0.1",\n  "deps": {}\n}\n');
  });

  it('tolerates varied spacing around the colon', () => {
    expect(replaceManifestVersion('{"version":"1.0.0"}', '2.0.0')).toBe('{"version":"2.0.0"}');
    expect(replaceManifestVersion('{ "version" :  "1.0.0" }', '2.0.0')).toBe('{ "version" :  "2.0.0" }');
  });

  it('returns null when there is no version field', () => {
    expect(replaceManifestVersion('{"name":"x"}', '1.0.0')).toBeNull();
  });

  it('only touches the TOP-LEVEL version, never nested or in-string occurrences', () => {
    const src = [
      '{',
      '  "name": "@ist/x",',
      '  "version": "1.0.0",',
      '  "dependencies": { "version": "9.9.9", "foo-version": "3.3.3" },',
      '  "description": "requires version 1.0.0 exactly"',
      '}',
      '',
    ].join('\n');
    const out = replaceManifestVersion(src, '2.0.0');
    // Top-level bumped...
    expect(out).toContain('"version": "2.0.0"');
    // ...while nested + in-string occurrences are untouched.
    expect(out).toContain('"dependencies": { "version": "9.9.9", "foo-version": "3.3.3" }');
    expect(out).toContain('"description": "requires version 1.0.0 exactly"');
    // Exactly one byte-span changed: the first (top-level) version field.
    expect(out).toBe(src.replace('"version": "1.0.0"', '"version": "2.0.0"'));
  });

  it('returns null when version exists only nested (no top-level field)', () => {
    expect(replaceManifestVersion('{"deps":{"version":"1.0.0"}}', '2.0.0')).toBeNull();
  });
});

describe('FsManifestWriteAdapter', () => {
  it('writes the new version to disk, preserving indentation + trailing newline', () => {
    const dir = tmp();
    const p = join(dir, 'snapshot.json');
    const original = '{\n    "name": "pkg",\n    "version": "0.3.0"\n}\n';
    writeFileSync(p, original, 'utf8');

    new FsManifestWriteAdapter().writeVersion(p, '0.3.1');
    expect(readFileSync(p, 'utf8')).toBe('{\n    "name": "pkg",\n    "version": "0.3.1"\n}\n');
  });

  it('throws if the manifest has no version field', () => {
    const dir = tmp();
    const p = join(dir, 'bad.json');
    writeFileSync(p, '{"name":"pkg"}', 'utf8');
    expect(() => new FsManifestWriteAdapter().writeVersion(p, '1.0.0')).toThrow(
      ManifestVersionFieldMissingError,
    );
  });

  it('is idempotent when the version already matches', () => {
    const dir = tmp();
    const p = join(dir, 'm.json');
    const original = '{\n  "version": "1.0.0"\n}\n';
    writeFileSync(p, original, 'utf8');
    new FsManifestWriteAdapter().writeVersion(p, '1.0.0');
    expect(readFileSync(p, 'utf8')).toBe(original);
  });
});
