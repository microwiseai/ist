/**
 * REAL-NETWORK co-validation E2E (ADR 0006) — full-path proof against the exact
 * owner-observed failure, using the REAL @glpkg/verify default deps (real
 * anonymous npmjs prober), NOT the DI fixtures.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ★ OPT-IN + DOUBLE-GUARDED. This test hits the real network and is SKIPPED by
 *   default. It runs ONLY when BOTH:
 *     - env  DISTKIT_E2E_REAL=1   (explicit opt-in), AND
 *     - @glpkg/verify is linked/resolvable (dev-only, type-opaque dynamic import
 *       so tsc/vitest never require it on a clean checkout).
 *   In normal/offline CI it neither errors nor runs.
 *
 *     DISTKIT_E2E_REAL=1 npx vitest run src/install-verifier.realnet.e2e.test.ts --disableConsoleIntercept
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * The owner-observed break: a published package declared `@gitdot/clone-lib
 * ^0.2.0`, which is NOT on registry.npmjs.org → a token-less `npm install` 404s
 * for the first user. Here the REAL anonymous prober targets @gitdot/clone-lib on
 * npmjs (ecosystem 'npm', intendedPath bootstrap-native) → real 404 →
 * reason '404-missing' → distkit judge verdict BLOCK (PREFLIGHT_NOT_FOUND).
 */
import { describe, it, expect, vi } from 'vitest';
import { publishRelease } from './index.js';
import { createInstallVerifierPort } from './adapters/index.js';
import type { AuthProvider, ReleaseInput, ReleasePorts, TarballResult } from './index.js';

// ── Guarded engine load (type-opaque specifier — no TS2307 when absent) ───────
const ENGINE_PKG: string = '@glpkg/verify';
/* eslint-disable @typescript-eslint/no-explicit-any */
let engineAvailable = false;
let verifyInstallClosure: (req: any, deps?: any) => Promise<any> = async () => {
  throw new Error('@glpkg/verify not linked');
};
let createDefaultDeps: (opts?: any) => any = () => ({});

try {
  const engine = (await import(ENGINE_PKG)) as {
    verifyInstallClosure: typeof verifyInstallClosure;
    createDefaultDeps: typeof createDefaultDeps;
  };
  verifyInstallClosure = engine.verifyInstallClosure;
  createDefaultDeps = engine.createDefaultDeps;
  engineAvailable = typeof verifyInstallClosure === 'function' && typeof createDefaultDeps === 'function';
} catch {
  engineAvailable = false;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const RUN_REAL = !!process.env.DISTKIT_E2E_REAL && engineAvailable;

const TARBALL: TarballResult = { bytes: new Uint8Array([1, 2, 3]), digest: 'sha256:deadbeef' };

function makePorts(installVerifier: ReleasePorts['installVerifier']): ReleasePorts {
  return {
    preflightRegistry: { probe: vi.fn(async () => ({ status: 200 })) },
    genericRegistry: {
      headGeneric: vi.fn(async () => ({ exists: false, digest: undefined })),
      putGeneric: vi.fn(async () => {}),
    },
    tarball: { build: vi.fn(async () => TARBALL) },
    git: { commit: vi.fn(async () => {}), tag: vi.fn(async () => {}), push: vi.fn(async () => {}) },
    auth: { headersFor: vi.fn(async () => ({ authorization: 'Bearer test' })) } as AuthProvider,
    license: { syncWithDeps: vi.fn(async () => {}) },
    installVerifier,
  };
}

function makeInput(over: Partial<ReleaseInput> = {}): ReleaseInput {
  return {
    packageName: '@gitdot/clone-lib',
    currentVersion: '1.0.0',
    bump: { type: 'minor' },
    manifestPath: 'manifest.json',
    declaredSpecs: [],
    closure: [],
    artifactFiles: [{ path: 'manifest.json', content: new Uint8Array([9]) }],
    accessTier: 'public',
    accessDeps: [],
    uploadTarget: { group: 'microwiseai', url: 'https://reg.test/' },
    ecosystem: 'npm',
    intendedPath: { kind: 'bootstrap-native' },
    // no expectedTierFor: default 'unknown' (irrelevant here — 404, not 401)
    ...over,
  };
}

describe('REAL-NET E2E — availability / opt-in', () => {
  it(
    RUN_REAL
      ? 'DISTKIT_E2E_REAL=1 + engine linked — running the real-network 404 proof'
      : 'SKIPPED by default (set DISTKIT_E2E_REAL=1 AND link @glpkg/verify to run)',
    () => {
      expect(typeof RUN_REAL).toBe('boolean');
    },
  );
});

describe.skipIf(!RUN_REAL)('REAL-NET E2E — @gitdot/clone-lib npmjs 404 → BLOCK (owner co-validation)', () => {
  it('the REAL anonymous npmjs prober 404s @gitdot/clone-lib → judge BLOCKS (PREFLIGHT_NOT_FOUND)', async () => {
    // 1. REAL engine + REAL default deps (real anonymous https prober, real network).
    const req = {
      target: '@gitdot/clone-lib',
      version: '^0.2.0', // the exact owner-declared spec (absent from npmjs)
      ecosystem: 'npm',
      intendedPath: { kind: 'bootstrap-native' },
      // no packageLockPath → direct-only probe of the target on npmjs
    };
    const result = await verifyInstallClosure(req, createDefaultDeps());

    // 2. Print the real-network proof for the reporter.
    // eslint-disable-next-line no-console
    console.log('\n=== ADR 0006 REAL-NETWORK proof (owner-observed break) ===');
    // eslint-disable-next-line no-console
    console.log(`  request: ${req.target}@${req.version} ecosystem=${req.ecosystem} path=bootstrap-native (npmjs)`);
    for (const m of result.members) {
      // eslint-disable-next-line no-console
      console.log(`  member: ${m.name}  status=${m.status}  reason=${m.reason}  registry=${m.resolvedRegistry}`);
    }
    // eslint-disable-next-line no-console
    console.log(`  ecosystemDepth=${result.ecosystemDepth}  closureComplete=${result.closureComplete}`);

    // 3. Engine contract: the target member is a real 404-missing.
    const member = result.members.find((m: { name: string }) => m.name === '@gitdot/clone-lib');
    expect(member).toBeDefined();
    expect(member.status).toBe(404);
    expect(member.reason).toBe('404-missing');

    // 4. Feed the REAL result through the port → distkit judge → BLOCK.
    const ports = makePorts(createInstallVerifierPort(async () => result));
    let verdict: 'PASS' | 'BLOCK' = 'PASS';
    let code: string | undefined;
    try {
      await publishRelease(makeInput(), ports);
    } catch (err) {
      verdict = 'BLOCK';
      code = (err as { code?: string }).code;
    }
    // eslint-disable-next-line no-console
    console.log(`  → distkit gate verdict: ${verdict}${code ? ` (${code})` : ''}\n`);

    expect(verdict).toBe('BLOCK');
    expect(code).toBe('PREFLIGHT_NOT_FOUND');
  }, 30_000);
});
