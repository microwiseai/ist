import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseSkitManifest, countComponents, validatePromptInstallPath } from './skit-parser.js';
import type { SkitManifest } from '../types/skit.js';

const TEST_DIR = join(tmpdir(), 'skit-parser-test');

const validManifest: SkitManifest = {
  name: '@test/package',
  version: '1.0.0',
  description: 'Test package',
  type: 'skit',
  components: {
    profiles: [
      { name: 'test-profile', file: 'profiles/test.json', description: 'Test profile' },
    ],
    prompts: [
      { name: 'test-prompt', file: 'prompts/test.md' },
    ],
  },
  install: {
    profiles: '~/.loggable-session/profiles/',
    prompts: '~/.ucl/prompts/',
  },
};

describe('parseSkitManifest', () => {
  beforeEach(async () => {
    await mkdir(TEST_DIR, { recursive: true });
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  it('should parse a valid skit.json', async () => {
    await writeFile(
      join(TEST_DIR, 'skit.json'),
      JSON.stringify(validManifest, null, 2)
    );

    const result = await parseSkitManifest(TEST_DIR);

    expect(result.name).toBe('@test/package');
    expect(result.version).toBe('1.0.0');
    expect(result.type).toBe('skit');
    expect(result.components.profiles).toHaveLength(1);
    expect(result.components.prompts).toHaveLength(1);
  });

  it('should throw on missing skit.json', async () => {
    await expect(parseSkitManifest(TEST_DIR)).rejects.toThrow('skit.json not found');
  });

  it('should throw on invalid JSON', async () => {
    await writeFile(join(TEST_DIR, 'skit.json'), '{ invalid json }');

    await expect(parseSkitManifest(TEST_DIR)).rejects.toThrow('Invalid JSON');
  });

  it('should throw on missing name field', async () => {
    const invalid = { ...validManifest, name: undefined };
    await writeFile(
      join(TEST_DIR, 'skit.json'),
      JSON.stringify(invalid, null, 2)
    );

    await expect(parseSkitManifest(TEST_DIR)).rejects.toThrow('missing required field: name');
  });

  it('should throw on invalid type', async () => {
    const invalid = { ...validManifest, type: 'npm' };
    await writeFile(
      join(TEST_DIR, 'skit.json'),
      JSON.stringify(invalid, null, 2)
    );

    await expect(parseSkitManifest(TEST_DIR)).rejects.toThrow('Invalid package type');
  });
});

describe('countComponents', () => {
  it('should count all components', () => {
    expect(countComponents(validManifest)).toBe(2);
  });

  it('should handle empty components', () => {
    const empty: SkitManifest = {
      ...validManifest,
      components: {},
    };
    expect(countComponents(empty)).toBe(0);
  });

  it('should count only existing component types', () => {
    const profilesOnly: SkitManifest = {
      ...validManifest,
      components: {
        profiles: [
          { name: 'a', file: 'a.json' },
          { name: 'b', file: 'b.json' },
          { name: 'c', file: 'c.json' },
        ],
      },
    };
    expect(countComponents(profilesOnly)).toBe(3);
  });
});

describe('validatePromptInstallPath', () => {
  function makeManifest(overrides: Partial<SkitManifest> = {}): SkitManifest {
    return {
      name: '@test/pkg',
      version: '1.0.0',
      type: 'skit',
      components: {
        prompts: [{ name: 'my-prompt', file: 'prompts/my-prompt.md' }],
      },
      install: {
        prompts: '~/.ist/prompts/global/',
      },
      ...overrides,
    };
  }

  // --- Valid paths ---

  it('should accept ~/.ist/prompts/global/', () => {
    const manifest = makeManifest({ install: { prompts: '~/.ist/prompts/global/' } });
    expect(validatePromptInstallPath(manifest)).toBeNull();
  });

  it('should accept ~/.ist/prompts/global (without trailing slash)', () => {
    const manifest = makeManifest({ install: { prompts: '~/.ist/prompts/global' } });
    expect(validatePromptInstallPath(manifest)).toBeNull();
  });

  it('should accept ~/.ist/prompts/profiles/<name>/', () => {
    const manifest = makeManifest({ install: { prompts: '~/.ist/prompts/profiles/reviewer/' } });
    expect(validatePromptInstallPath(manifest)).toBeNull();
  });

  it('should accept ~/.ist/prompts/sessions/<name>/', () => {
    const manifest = makeManifest({ install: { prompts: '~/.ist/prompts/sessions/my-session/' } });
    expect(validatePromptInstallPath(manifest)).toBeNull();
  });

  // --- Invalid paths ---

  it('should reject ~/.ist/prompts/ (root prompts dir)', () => {
    const manifest = makeManifest({ install: { prompts: '~/.ist/prompts/' } });
    const error = validatePromptInstallPath(manifest);
    expect(error).not.toBeNull();
    expect(error).toContain('Invalid prompt install path');
    expect(error).toContain('~/.ist/prompts/');
  });

  it('should reject arbitrary paths', () => {
    const manifest = makeManifest({ install: { prompts: '~/.ucl/prompts/' } });
    const error = validatePromptInstallPath(manifest);
    expect(error).not.toBeNull();
    expect(error).toContain('Invalid prompt install path');
  });

  it('should reject ~/.ist/prompts/profiles/ without profile name', () => {
    const manifest = makeManifest({ install: { prompts: '~/.ist/prompts/profiles/' } });
    const error = validatePromptInstallPath(manifest);
    expect(error).not.toBeNull();
    expect(error).toContain('Invalid prompt install path');
  });

  // --- Missing install.prompts ---

  it('should error when install.prompts is missing but prompts exist', () => {
    const manifest = makeManifest({ install: {} });
    const error = validatePromptInstallPath(manifest);
    expect(error).not.toBeNull();
    expect(error).toContain('Missing install.prompts path');
  });

  it('should error when install is undefined but prompts exist', () => {
    const manifest = makeManifest({ install: undefined as any });
    const error = validatePromptInstallPath(manifest);
    expect(error).not.toBeNull();
    expect(error).toContain('Missing install.prompts path');
  });

  // --- No prompts = no validation needed ---

  it('should return null when no prompts in components', () => {
    const manifest = makeManifest({
      components: { profiles: [{ name: 'p', file: 'p.md' }] },
      install: {},
    });
    expect(validatePromptInstallPath(manifest)).toBeNull();
  });

  it('should return null when prompts array is empty', () => {
    const manifest = makeManifest({
      components: { prompts: [] },
      install: {},
    });
    expect(validatePromptInstallPath(manifest)).toBeNull();
  });
});
