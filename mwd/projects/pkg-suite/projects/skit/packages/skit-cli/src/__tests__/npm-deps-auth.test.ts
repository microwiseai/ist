/**
 * installNpmDeps auth inheritance (0.1.43): the proxy batch's temp .npmrc must
 * carry the user's proxy auth as an ENV REFERENCE (never a token value), keep
 * the anonymous behavior when there is no auth, and a registry 401 must surface
 * the real HTTP status + URL — not "skit.json not found".
 *
 * Driven end-to-end through installSkit (local kit dir) with execSync mocked:
 * the mock snapshots the temp .npmrc + child env at call time, then throws so the
 * install stops before touching ~/.ist.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Captured {
  command: string;
  npmrcPath?: string;
  npmrc?: string;
  env?: NodeJS.ProcessEnv;
}
const calls: Captured[] = [];
let failWith: Error | null = null;

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execSync: vi.fn((command: string, opts?: { env?: NodeJS.ProcessEnv }) => {
      const npmrcPath = opts?.env?.NPM_CONFIG_USERCONFIG;
      calls.push({
        command,
        npmrcPath,
        npmrc: npmrcPath && existsSync(npmrcPath) ? readFileSync(npmrcPath, 'utf-8') : undefined,
        env: opts?.env,
      });
      throw failWith ?? new Error('STOP_AFTER_CAPTURE');
    }),
  };
});

const { installSkit } = await import('../lib.js');

const PROXY = 'https://proxy.test.dev';
const SECRET = 'npm_PLAINTEXT_SECRET_abcdef123456';
let root: string;
let kitDir: string;
const savedEnv = { ...process.env };

function writeKit() {
  writeFileSync(
    join(kitDir, 'skit.json'),
    JSON.stringify({
      name: '@microwiseai/qa-kit',
      version: '1.0.0',
      type: 'skit',
      components: {},
      dependencies: {
        npm: { '@microwiseai/ssot-checker': { version: '1.0.0', source: 'proxy' } },
      },
    })
  );
}

beforeEach(() => {
  calls.length = 0;
  failWith = null;
  root = mkdtempSync(join(tmpdir(), 'skit-npmdeps-auth-'));
  kitDir = join(root, 'kit');
  mkdirSync(kitDir);
  writeKit();
  process.env = { ...savedEnv, IST_REGISTRY_URL: PROXY };
  delete process.env.IST_SESSION_TOKEN;
  delete process.env.npm_config_userconfig;
  process.env.NPM_CONFIG_USERCONFIG = join(root, 'user.npmrc');
});
afterEach(() => {
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

function proxyCall(): Captured {
  const c = calls.find((x) => x.command.includes('@microwiseai/ssot-checker'));
  expect(c, 'proxy npm install was invoked').toBeDefined();
  return c!;
}

describe('installNpmDeps — proxy auth inheritance', () => {
  it('(a) plaintext user token → temp npmrc has only a ${VAR} reference; value rides in child env', async () => {
    writeFileSync(process.env.NPM_CONFIG_USERCONFIG!, `//proxy.test.dev/:_authToken=${SECRET}\n`);
    const result = await installSkit(kitDir);
    expect(result.success).toBe(false);

    const c = proxyCall();
    expect(c.npmrcPath).not.toBe(join(root, 'user.npmrc'));
    expect(c.npmrc).toContain('@microwiseai:registry=https://proxy.test.dev');
    expect(c.npmrc).toContain('//proxy.test.dev/:_authToken=${SKIT_NPM_AUTH_0}');
    expect(c.npmrc).not.toContain(SECRET);
    expect(c.env?.SKIT_NPM_AUTH_0).toBe(SECRET);
    // temp file removed in finally
    expect(existsSync(c.npmrcPath!)).toBe(false);
    // token never in the reported error
    expect(result.error).not.toContain(SECRET);
  });

  it('(a) env-reference user line (IST_SESSION_TOKEN) is copied as-is', async () => {
    process.env.IST_SESSION_TOKEN = 'sess-secret-value';
    writeFileSync(
      process.env.NPM_CONFIG_USERCONFIG!,
      '//proxy.test.dev/:_authToken=${IST_SESSION_TOKEN}\n'
    );
    await installSkit(kitDir);
    const c = proxyCall();
    expect(c.npmrc).toContain('//proxy.test.dev/:_authToken=${IST_SESSION_TOKEN}');
    expect(c.npmrc).not.toContain('sess-secret-value');
  });

  it('(b) no auth anywhere → anonymous temp npmrc, unchanged behavior', async () => {
    await installSkit(kitDir);
    const c = proxyCall();
    expect(c.npmrc).not.toContain('_authToken');
    expect(Object.keys(c.env ?? {}).some((k) => k.startsWith('SKIT_NPM_AUTH_'))).toBe(false);
  });

  it('(c) registry 401 → error carries HTTP 401 + URL, not "not found"', async () => {
    const err = new Error('Command failed: npm install -g @microwiseai/ssot-checker@1.0.0') as Error & {
      stderr?: string;
    };
    err.stderr =
      'npm error code E401\n' +
      'npm error 401 Unauthorized - GET https://proxy.test.dev/@microwiseai%2fssot-checker - Authentication required';
    failWith = err;
    const result = await installSkit(kitDir);
    expect(result.success).toBe(false);
    expect(result.error).toContain('HTTP 401');
    expect(result.error).toContain('https://proxy.test.dev/@microwiseai%2fssot-checker');
    expect(result.error).toMatch(/authentication required/i);
    expect(result.error).not.toMatch(/not found/i);
  });
});

describe('installSkit dry-run of a remote spec', () => {
  it('does not misreport "skit.json not found in <staging>"', async () => {
    const result = await installSkit('@microwiseai/definitely-not-staged-kit', { dryRun: true });
    expect(result.success).toBe(false);
    expect(result.error).not.toMatch(/skit\.json not found/);
    expect(result.error).toMatch(/Dry-run/);
  });
});
