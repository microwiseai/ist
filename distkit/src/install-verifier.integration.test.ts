/**
 * INTEGRATION E2E (ADR 0006) — the REAL @glpkg/verify engine wired into distkit's
 * pre-publish gate over the shared 4-case fixtures (A–D).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ★ PORTABLE / OPTIONAL: @glpkg/verify is NOT a committed dependency of
 *   distkit-core (core ships ZERO runtime dep — the engine is DI-injected at the
 *   gate, never bundled). This test loads the engine via a TYPE-OPAQUE dynamic
 *   import so that on a CLEAN CHECKOUT with the engine absent, `npm install`,
 *   `tsc --noEmit`, and `vitest run` ALL succeed and this suite SKIPS cleanly
 *   (never errors). When the engine is linked it RUNS the full 4-case matrix.
 *
 *   To RUN this test locally, make @glpkg/verify resolvable from this package —
 *   e.g. symlink it into node_modules (dev-only, git-ignored):
 *     ln -s <abs>/glpkg/packages/verify node_modules/@glpkg/verify
 *   (Once @glpkg/verify is published post-gate, add it as a normal semver
 *   devDependency instead and drop the dynamic-import guard.)
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Per case the harness runs the REAL
 * `verifyInstallClosure(request, buildFixtureDeps(case))` with the fixture's
 * INJECTED probe/closure (deterministic, NO network), then:
 *   1. asserts the engine OUTPUT contract: toExpectedShape(result) === case.expected;
 *   2. feeds that real result through createInstallVerifierPort → publishRelease
 *      step-3b judge and asserts the distkit VERDICT === case.distkitGateExpectation
 *      (A = BLOCK w/ PREFLIGHT_NOT_FOUND from 404-missing; B/C/D = PASS).
 *
 * Case C (licensed 401) is the showstopper: a private/licensed member must NOT
 * block — the judge treats an expected-gated 401 as PASS (distinct from a 404).
 */
import { describe, it, expect, vi } from 'vitest';
import { publishRelease } from './index.js';
import { createInstallVerifierPort } from './adapters/index.js';
import type { AuthProvider, ExpectedTierResolver, ReleaseInput, ReleasePorts, TarballResult } from './index.js';

// ── Guarded engine load ──────────────────────────────────────────────────────
// The specifiers are annotated `: string` (NOT string-literal types) so tsc does
// NOT attempt module resolution (no TS2307 when @glpkg/verify is absent) and
// leaves each `import()` as a runtime call. They resolve only when the dev link
// is present; otherwise the catch flips `engineAvailable` false → the suite skips.
const ENGINE_PKG: string = '@glpkg/verify';
const FIXTURES_PKG: string = '@glpkg/verify/fixtures';

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyFn = (...args: any[]) => any;
let engineAvailable = false;
let verifyInstallClosure: (req: any, deps: any) => Promise<any> = async () => {
  throw new Error('@glpkg/verify not linked');
};
let VERIFY_FIXTURE_CASES: any[] = [];
let buildFixtureDeps: AnyFn = () => ({});
let toExpectedShape: AnyFn = (r: any) => r;

try {
  const engine = (await import(ENGINE_PKG)) as { verifyInstallClosure: typeof verifyInstallClosure };
  const fixtures = (await import(FIXTURES_PKG)) as {
    VERIFY_FIXTURE_CASES: any[];
    buildFixtureDeps: AnyFn;
    toExpectedShape: AnyFn;
  };
  verifyInstallClosure = engine.verifyInstallClosure;
  VERIFY_FIXTURE_CASES = fixtures.VERIFY_FIXTURE_CASES;
  buildFixtureDeps = fixtures.buildFixtureDeps;
  toExpectedShape = fixtures.toExpectedShape;
  engineAvailable =
    typeof verifyInstallClosure === 'function' && Array.isArray(VERIFY_FIXTURE_CASES) && VERIFY_FIXTURE_CASES.length === 4;
} catch {
  engineAvailable = false;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const TARBALL: TarballResult = { bytes: new Uint8Array([1, 2, 3]), digest: 'sha256:deadbeef' };

/** Minimal all-mock release ports (no network) with the injected verifier wired. */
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

/**
 * Expected-tier resolver reflecting the DEP-PUBLISHER's declaration (ADR 0002
 * §D6). The fixtures don't encode a tier, so we key on the licensed member name:
 * `@licensed/*` → 'licensed' (⇒ its 401 is exists-but-gated → PASS). Everything
 * else → 'unknown' (a 401 there would also PASS by default; only an expected
 * `'public'` that 401s would BLOCK).
 */
const expectedTierFor: ExpectedTierResolver = (m) => (m.name.startsWith('@licensed/') ? 'licensed' : 'unknown');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeInput(c: any, over: Partial<ReleaseInput> = {}): ReleaseInput {
  return {
    packageName: c.request.target,
    currentVersion: '1.0.0',
    bump: { type: 'minor' },
    manifestPath: 'manifest.json',
    declaredSpecs: [], // exact-version gate trivially passes (isolates the verify gate)
    closure: [], // step-3 anonymous preflight is empty ⇒ isolates step-3b install-verify
    artifactFiles: [{ path: 'manifest.json', content: new Uint8Array([9]) }],
    accessTier: 'public',
    accessDeps: [],
    uploadTarget: { group: 'microwiseai', url: 'https://reg.test/' },
    // install-verify inputs (mirror the fixture request):
    ecosystem: c.request.ecosystem,
    intendedPath: c.request.intendedPath,
    packageLockPath: c.request.packageLockPath,
    expectedTierFor,
    ...over,
  };
}

type Verdict = { id: string; verdict: 'PASS' | 'BLOCK'; code?: string };

// Always-on documentation of link state (clean signal whether skipped or run).
describe('INTEGRATION — @glpkg/verify engine availability', () => {
  it(
    engineAvailable
      ? 'engine linked — running the real-engine 4-case matrix'
      : 'engine ABSENT — integration SKIPPED cleanly (link @glpkg/verify to run)',
    () => {
      expect(typeof engineAvailable).toBe('boolean');
    },
  );
});

describe.skipIf(!engineAvailable)('INTEGRATION — real @glpkg/verify engine → distkit gate (4-case A–D)', () => {
  for (const c of VERIFY_FIXTURE_CASES) {
    it(`case ${c.id} (${c.title}) — engine contract + gate verdict = ${c.distkitGateExpectation}`, async () => {
      // 1. REAL engine, deterministic (fixture-injected probe + closure).
      const result = await verifyInstallClosure(c.request, buildFixtureDeps(c));

      // 1a. engine OUTPUT contract must match the shared fixture exactly.
      expect(toExpectedShape(result)).toEqual(c.expected);

      // 2. wire the REAL engine result through the port → publishRelease judge.
      const installVerifier = createInstallVerifierPort(async () => result);
      const ports = makePorts(installVerifier);

      if (c.distkitGateExpectation === 'BLOCK') {
        // The only BLOCK case (A) is a 404-missing → PREFLIGHT_NOT_FOUND.
        await expect(publishRelease(makeInput(c), ports)).rejects.toMatchObject({
          code: 'PREFLIGHT_NOT_FOUND',
        });
      } else {
        const r = await publishRelease(makeInput(c), ports);
        expect(r.uploaded).toBe(true); // PASS ⇒ flow completes through upload
      }
    });
  }

  it('produces the full RED/GREEN matrix (verdict + error code per case)', async () => {
    const matrix: Verdict[] = [];
    for (const c of VERIFY_FIXTURE_CASES) {
      const result = await verifyInstallClosure(c.request, buildFixtureDeps(c));
      expect(toExpectedShape(result)).toEqual(c.expected); // contract re-check per case
      const ports = makePorts(createInstallVerifierPort(async () => result));
      try {
        await publishRelease(makeInput(c), ports);
        matrix.push({ id: c.id, verdict: 'PASS' });
      } catch (err) {
        matrix.push({ id: c.id, verdict: 'BLOCK', code: (err as { code?: string }).code });
      }
    }

    // eslint-disable-next-line no-console
    console.log('\n=== ADR 0006 install-verify 4-case matrix (real engine) ===');
    for (const m of matrix) {
      const fixture = VERIFY_FIXTURE_CASES.find((c) => c.id === m.id)!;
      // eslint-disable-next-line no-console
      console.log(
        `  ${m.id}: verdict=${m.verdict}${m.code ? ` (${m.code})` : ''}` +
          `  expected=${fixture.distkitGateExpectation}  depth=${fixture.expected.ecosystemDepth}`,
      );
    }

    // Assert every verdict matches the fixture's distkit gate expectation.
    for (const m of matrix) {
      const fixture = VERIFY_FIXTURE_CASES.find((c) => c.id === m.id)!;
      expect(m.verdict).toBe(fixture.distkitGateExpectation);
    }
    // And the specific code for the one BLOCK case.
    expect(matrix.find((m) => m.id === 'A')).toMatchObject({ verdict: 'BLOCK', code: 'PREFLIGHT_NOT_FOUND' });
  });

  it('case D (bootstrap-native, direct-only) PASSES but LOUD-flags unverified depth', async () => {
    const c = VERIFY_FIXTURE_CASES.find((x) => x.id === 'D');
    if (!c) throw new Error('fixture D missing');
    const result = await verifyInstallClosure(c.request, buildFixtureDeps(c));
    expect(result.ecosystemDepth).toBe('direct-only');
    const warns: string[] = [];
    const ports = makePorts(createInstallVerifierPort(async () => result));
    const r = await publishRelease(makeInput(c, { onVerifyWarn: (msg) => warns.push(msg) }), ports);
    expect(r.uploaded).toBe(true);
    expect(warns).toHaveLength(1);
    // depth direct-only AND closureComplete=false ⇒ both flagged in one LOUD warning.
    expect(warns[0]).toMatch(/deep transitive NOT verified for npm \(direct-only, closure incomplete\)/);
    expect(r.verifyWarnings).toEqual(warns);
  });
});
