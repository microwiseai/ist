import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeFile, mkdir, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { expandPath, getInstallPath, installComponent, installAllComponents } from './file-copy.js';
import { DEFAULT_INSTALL_PATHS, type SkitManifest } from '../types/skit.js';

const TEST_DIR = join(tmpdir(), 'skit-file-copy-test');
const STAGING_DIR = join(TEST_DIR, 'staging');
const TARGET_DIR = join(TEST_DIR, 'target');

describe('expandPath', () => {
  it('should expand ~ to home directory', () => {
    const result = expandPath('~/.config/test');
    expect(result).toBe(join(homedir(), '.config/test'));
  });

  it('should not modify absolute paths', () => {
    const result = expandPath('/absolute/path');
    expect(result).toBe('/absolute/path');
  });

  it('should not modify relative paths without ~', () => {
    const result = expandPath('relative/path');
    expect(result).toBe('relative/path');
  });
});

describe('getInstallPath', () => {
  const manifest: SkitManifest = {
    name: '@test/pkg',
    version: '1.0.0',
    type: 'skit',
    components: {},
    install: {
      profiles: '~/custom/profiles/',
    },
  };

  it('should use custom path from manifest', () => {
    const result = getInstallPath(manifest, 'profiles', DEFAULT_INSTALL_PATHS);
    expect(result).toBe(join(homedir(), 'custom/profiles/'));
  });

  it('should fallback to default path', () => {
    const result = getInstallPath(manifest, 'prompts', DEFAULT_INSTALL_PATHS);
    expect(result).toBe(join(homedir(), '.ist/prompts/global/'));
  });
});

describe('installComponent', () => {
  beforeEach(async () => {
    await mkdir(STAGING_DIR, { recursive: true });
    await mkdir(TARGET_DIR, { recursive: true });
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  it('should copy file to target directory', async () => {
    const sourceFile = 'profiles/test.json';
    const sourcePath = join(STAGING_DIR, sourceFile);
    await mkdir(join(STAGING_DIR, 'profiles'), { recursive: true });
    await writeFile(sourcePath, '{"test": true}');

    const result = await installComponent(
      STAGING_DIR,
      TARGET_DIR,
      sourceFile,
      'profiles',
      'test-profile'
    );

    expect(result.success).toBe(true);
    expect(result.targetPath).toBe(join(TARGET_DIR, 'test.json'));

    const content = await readFile(result.targetPath, 'utf-8');
    expect(content).toBe('{"test": true}');
  });

  it('should return error on missing source file', async () => {
    const result = await installComponent(
      STAGING_DIR,
      TARGET_DIR,
      'missing/file.json',
      'profiles',
      'missing'
    );

    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
  });
});

describe('installAllComponents', () => {
  beforeEach(async () => {
    await mkdir(STAGING_DIR, { recursive: true });
    await mkdir(join(STAGING_DIR, 'profiles'), { recursive: true });
    await mkdir(join(STAGING_DIR, 'prompts'), { recursive: true });
    await writeFile(join(STAGING_DIR, 'profiles/a.json'), '{"a": 1}');
    await writeFile(join(STAGING_DIR, 'profiles/b.json'), '{"b": 2}');
    await writeFile(join(STAGING_DIR, 'prompts/c.md'), '# Prompt C');
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  it('should install all components', async () => {
    const manifest: SkitManifest = {
      name: '@test/full',
      version: '2.0.0',
      type: 'skit',
      components: {
        profiles: [
          { name: 'a', file: 'profiles/a.json' },
          { name: 'b', file: 'profiles/b.json' },
        ],
        prompts: [
          { name: 'c', file: 'prompts/c.md' },
        ],
      },
      install: {
        profiles: join(TARGET_DIR, 'profiles'),
        prompts: join(TARGET_DIR, 'prompts'),
      },
    };

    const summary = await installAllComponents(manifest, STAGING_DIR, DEFAULT_INSTALL_PATHS);

    expect(summary.packageName).toBe('@test/full');
    expect(summary.version).toBe('2.0.0');
    expect(summary.totalComponents).toBe(3);
    expect(summary.successCount).toBe(3);
    expect(summary.failCount).toBe(0);
  });
});
