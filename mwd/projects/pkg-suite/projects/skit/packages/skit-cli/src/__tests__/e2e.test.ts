/**
 * E2E Tests for skit CLI - list, uninstall, and install tracking
 *
 * These tests run actual CLI commands and verify real file system changes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { writeFile, mkdir, rm, readFile, access } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Every test spawns `node dist/index.js` (process start ≈1–3s, more under the
// parallel full run) — the 5s default timed out intermittently.
vi.setConfig({ testTimeout: 30_000 });
const CLI_PATH = join(__dirname, '../../dist/index.js');

// Use isolated test directory (not real ~/.ist)
const TEST_HOME = join(tmpdir(), 'skit-e2e-test-home');
const TEST_IST_DIR = join(TEST_HOME, '.ist');
const REGISTRY_PATH = join(TEST_IST_DIR, 'installed-kits.json');
const PROFILES_DIR = join(TEST_IST_DIR, 'profiles');
const PROMPTS_DIR = join(TEST_IST_DIR, 'prompts', 'global');

/**
 * Run skit CLI command with isolated HOME
 */
function runSkit(args: string): { stdout: string; stderr: string; exitCode: number } {
  try {
    const stdout = execSync(`node ${CLI_PATH} ${args}`, {
      encoding: 'utf-8',
      env: { ...process.env, HOME: TEST_HOME },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { stdout, stderr: '', exitCode: 0 };
  } catch (error: any) {
    return {
      stdout: error.stdout || '',
      stderr: error.stderr || '',
      exitCode: error.status || 1,
    };
  }
}

/**
 * Directly write to installed-kits.json for test setup
 */
async function setupRegistry(data: Record<string, any>): Promise<void> {
  await mkdir(TEST_IST_DIR, { recursive: true });
  await writeFile(REGISTRY_PATH, JSON.stringify(data, null, 2));
}

/**
 * Read installed-kits.json
 */
async function readRegistry(): Promise<Record<string, any>> {
  try {
    const content = await readFile(REGISTRY_PATH, 'utf-8');
    return JSON.parse(content);
  } catch {
    return {};
  }
}

/**
 * Check if file exists
 */
async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Create a test file
 */
async function createTestFile(path: string, content: string = 'test'): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

describe('E2E: skit list', () => {
  beforeEach(async () => {
    await rm(TEST_HOME, { recursive: true, force: true });
    await mkdir(TEST_HOME, { recursive: true });
  });

  afterEach(async () => {
    await rm(TEST_HOME, { recursive: true, force: true });
  });

  it('should show "No kits installed" when registry is empty', async () => {
    // Given: installed-kits.json이 없거나 비어있음
    // (TEST_HOME이 비어있는 상태)

    // When: skit list 실행
    const { stdout } = runSkit('list');

    // Then: "No kits installed" 메시지 출력
    expect(stdout).toContain('No kits installed');
    expect(stdout).toContain('skit install');
  });

  it('should list installed kits with version and file count', async () => {
    // Given: 테스트용 kit이 설치된 상태 (registry에 기록됨)
    await setupRegistry({
      '@ist/tda-kit': {
        version: '0.2.0',
        installedAt: '2025-02-05T10:00:00Z',
        files: [
          '~/.ist/profiles/tda-manager.json',
          '~/.ist/profiles/tda-worker.json',
          '~/.ist/prompts/global/when-to-qa.md',
        ],
      },
      '@ist/qa-kit': {
        version: '0.1.0',
        installedAt: '2025-02-05T11:00:00Z',
        files: ['~/.ist/profiles/qa.json'],
      },
    });

    // When: skit list 실행
    const { stdout } = runSkit('list');

    // Then: 패키지명, 버전, 파일 수 표시
    expect(stdout).toContain('@ist/tda-kit');
    expect(stdout).toContain('v0.2.0');
    expect(stdout).toContain('3 files');
    expect(stdout).toContain('@ist/qa-kit');
    expect(stdout).toContain('v0.1.0');
    expect(stdout).toContain('1 file');
  });

  it('should output JSON when --json flag is used', async () => {
    // Given: kit이 설치된 상태
    await setupRegistry({
      '@ist/test-kit': {
        version: '1.0.0',
        installedAt: '2025-02-05T10:00:00Z',
        files: ['~/.ist/profiles/test.json'],
      },
    });

    // When: skit list --json 실행
    const { stdout } = runSkit('list --json');

    // Then: JSON 출력
    const parsed = JSON.parse(stdout);
    expect(parsed['@ist/test-kit']).toBeDefined();
    expect(parsed['@ist/test-kit'].version).toBe('1.0.0');
  });
});

describe('E2E: skit uninstall', () => {
  beforeEach(async () => {
    await rm(TEST_HOME, { recursive: true, force: true });
    await mkdir(TEST_HOME, { recursive: true });
  });

  afterEach(async () => {
    await rm(TEST_HOME, { recursive: true, force: true });
  });

  it('should show message when package is not installed', async () => {
    // Given: 빈 상태

    // When: skit uninstall non-existent 실행
    const { stdout } = runSkit('uninstall @ist/non-existent');

    // Then: not installed 메시지
    expect(stdout).toContain('not installed');
    expect(stdout).toContain('skit list');
  });

  it('should remove files and registry entry on uninstall', async () => {
    // Given: 테스트용 kit이 설치됨 (실제 파일 + registry 기록)
    const profilePath = join(PROFILES_DIR, 'test-profile.json');
    const promptPath = join(PROMPTS_DIR, 'test-prompt.md');

    await createTestFile(profilePath, '{"name": "test"}');
    await createTestFile(promptPath, '# Test Prompt');

    await setupRegistry({
      '@ist/test-kit': {
        version: '1.0.0',
        installedAt: '2025-02-05T10:00:00Z',
        files: [
          '~/.ist/profiles/test-profile.json',
          '~/.ist/prompts/global/test-prompt.md',
        ],
      },
    });

    // Verify files exist before uninstall
    expect(await fileExists(profilePath)).toBe(true);
    expect(await fileExists(promptPath)).toBe(true);

    // When: skit uninstall @ist/test-kit 실행
    const { stdout } = runSkit('uninstall @ist/test-kit');

    // Then:
    // - 파일들이 삭제됨
    expect(await fileExists(profilePath)).toBe(false);
    expect(await fileExists(promptPath)).toBe(false);

    // - registry에서 제거됨
    const registry = await readRegistry();
    expect(registry['@ist/test-kit']).toBeUndefined();

    // - 성공 메시지 출력
    expect(stdout).toContain('Uninstalled');
    expect(stdout).toContain('@ist/test-kit');
    expect(stdout).toContain('1.0.0');
    expect(stdout).toContain('2 file');
  });

  it('should only show what would be removed with --dry-run', async () => {
    // Given: 테스트용 kit이 설치됨
    const profilePath = join(PROFILES_DIR, 'dry-run-test.json');
    await createTestFile(profilePath, '{"test": true}');

    await setupRegistry({
      '@ist/dry-kit': {
        version: '0.5.0',
        installedAt: '2025-02-05T10:00:00Z',
        files: ['~/.ist/profiles/dry-run-test.json'],
      },
    });

    // When: skit uninstall --dry-run 실행
    const { stdout } = runSkit('uninstall @ist/dry-kit --dry-run');

    // Then:
    // - 삭제될 파일 목록 출력
    expect(stdout).toContain('dry-run');
    expect(stdout).toContain('dry-run-test.json');

    // - 실제 파일은 그대로 유지
    expect(await fileExists(profilePath)).toBe(true);

    // - registry도 그대로 유지
    const registry = await readRegistry();
    expect(registry['@ist/dry-kit']).toBeDefined();
  });
});

describe('E2E: Full lifecycle (list → uninstall → list)', () => {
  beforeEach(async () => {
    await rm(TEST_HOME, { recursive: true, force: true });
    await mkdir(TEST_HOME, { recursive: true });
  });

  afterEach(async () => {
    await rm(TEST_HOME, { recursive: true, force: true });
  });

  it('should handle complete install → list → uninstall → list flow', async () => {
    // Step 1: Initial state - no kits
    let result = runSkit('list');
    expect(result.stdout).toContain('No kits installed');

    // Step 2: Simulate install by creating registry and files
    const profilePath = join(PROFILES_DIR, 'lifecycle-test.json');
    await createTestFile(profilePath, '{"lifecycle": "test"}');
    await setupRegistry({
      '@ist/lifecycle-kit': {
        version: '1.2.3',
        installedAt: new Date().toISOString(),
        files: ['~/.ist/profiles/lifecycle-test.json'],
      },
    });

    // Step 3: List shows installed kit
    result = runSkit('list');
    expect(result.stdout).toContain('@ist/lifecycle-kit');
    expect(result.stdout).toContain('v1.2.3');
    expect(result.stdout).toContain('1 file');

    // Step 4: Uninstall the kit
    result = runSkit('uninstall @ist/lifecycle-kit');
    expect(result.stdout).toContain('Uninstalled');

    // Step 5: List shows no kits again
    result = runSkit('list');
    expect(result.stdout).toContain('No kits installed');

    // Step 6: File should be deleted
    expect(await fileExists(profilePath)).toBe(false);
  });

  it('should handle verbose output correctly', async () => {
    // Setup
    const profilePath = join(PROFILES_DIR, 'verbose-test.json');
    await createTestFile(profilePath, '{}');
    await setupRegistry({
      '@ist/verbose-kit': {
        version: '0.1.0',
        installedAt: new Date().toISOString(),
        files: ['~/.ist/profiles/verbose-test.json'],
      },
    });

    // When: skit uninstall --verbose 실행
    const { stdout } = runSkit('uninstall @ist/verbose-kit --verbose');

    // Then: 상세 출력 (파일 경로 포함)
    expect(stdout).toContain('verbose-test.json');
    expect(stdout).toContain('Uninstalled');
  });
});
