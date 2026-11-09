/**
 * Install-verification gate (ADR 0006) — POLICY JUDGE unit tests, all-mock, no
 * network. The engine (@glpkg/verify) is ACCESS-AGNOSTIC and returns RAW
 * per-member probes; distkit's publishRelease is the judge. These tests exercise
 * the judge matrix, the access-tier rule, fail-closed retry, the LOUD depth
 * flag, ordering, and the inert (backward-compatible) not-injected path.
 */
import { describe, it, expect, vi } from 'vitest';
import { publishRelease } from './index.js';
import type {
  AccessTier,
  AuthProvider,
  ExpectedTierResolver,
  InstallVerifierPort,
  MemberProbe,
  PreflightEntry,
  ReleaseInput,
  ReleasePorts,
  TarballResult,
  VerifyInstallClosureResult,
  VersionSpec,
} from './index.js';

const TARBALL: TarballResult = { bytes: new Uint8Array([1, 2, 3]), digest: 'sha256:deadbeef' };

/** A fully passing verify result unless overridden. */
function okResult(over: Partial<VerifyInstallClosureResult> = {}): VerifyInstallClosureResult {
  return {
    members: [member({ reason: 'ok', status: 200 })],
    closureComplete: true,
    ecosystemDepth: 'full-transitive',
    ...over,
  };
}

function member(over: Partial<MemberProbe> = {}): MemberProbe {
  return {
    name: '@ist/loggable-cli',
    version: '0.1.16',
    ecosystem: 'npm',
    resolvedRegistry: 'https://gitlab.example/api/v4/groups/1/-/packages/npm/',
    status: 200,
    reason: 'ok',
    ...over,
  };
}

function makePorts(
  over: {
    verifyResults?: VerifyInstallClosureResult[]; // queue; last repeats when exhausted
    withVerifier?: boolean; // default true
  } = {},
): ReleasePorts & {
  spies: { verify: ReturnType<typeof vi.fn>; put: ReturnType<typeof vi.fn>; build: ReturnType<typeof vi.fn>; order: string[] };
} {
  const order: string[] = [];
  const probe = vi.fn(async () => {
    order.push('probe');
    return { status: 200 };
  });
  const build = vi.fn(async () => {
    order.push('build');
    return TARBALL;
  });
  const head = vi.fn(async () => {
    order.push('head');
    return { exists: false, digest: undefined };
  });
  const put = vi.fn(async () => {
    order.push('put');
  });
  const commit = vi.fn(async () => {
    order.push('commit');
  });
  const tag = vi.fn(async () => {
    order.push('tag');
  });
  const push = vi.fn(async () => {
    order.push('push');
  });
  const headers = vi.fn(async () => {
    order.push('headers');
    return { authorization: 'Bearer test' };
  });
  const sync = vi.fn(async () => {
    order.push('sync');
  });

  const queue = [...(over.verifyResults ?? [okResult()])];
  const verify = vi.fn(async () => {
    order.push('verify');
    // shift, but keep repeating the last element once exhausted.
    return queue.length > 1 ? (queue.shift() as VerifyInstallClosureResult) : queue[0];
  });

  const auth: AuthProvider = { headersFor: headers };
  const ports: ReleasePorts = {
    preflightRegistry: { probe },
    genericRegistry: { headGeneric: head, putGeneric: put },
    tarball: { build },
    git: { commit, tag, push },
    auth,
    license: { syncWithDeps: sync },
  };
  if (over.withVerifier !== false) {
    ports.installVerifier = { verify } as InstallVerifierPort;
  }
  return { ...ports, spies: { verify, put, build, order } };
}

const CLOSURE: PreflightEntry[] = [
  { name: '@ist/loggable-cli', version: '0.1.16', url: 'https://reg.test/', group: 'microwiseai' },
];
const SPECS: VersionSpec[] = [{ name: '@ist/loggable-cli', spec: '0.1.16' }];

function makeInput(over: Partial<ReleaseInput> = {}): ReleaseInput {
  return {
    packageName: '@ist/beta',
    currentVersion: '0.1.3',
    bump: { type: 'minor' },
    manifestPath: 'snapshot.json',
    declaredSpecs: SPECS,
    closure: CLOSURE,
    artifactFiles: [{ path: 'snapshot.json', content: new Uint8Array([9]) }],
    accessTier: 'public',
    accessDeps: ['@ist/loggable-cli'],
    uploadTarget: { group: 'microwiseai', url: 'https://reg.test/' },
    // install-verify inputs (only consulted when a verifier is injected):
    ecosystem: 'npm',
    intendedPath: { kind: 'glpkg-routed', group: 'microwiseai' },
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Reason → verdict matrix.
// ---------------------------------------------------------------------------
describe('install-verify judge — reason → verdict', () => {
  it("'ok' passes: publish proceeds through build + upload", async () => {
    const ports = makePorts({ verifyResults: [okResult()] });
    const result = await publishRelease(makeInput(), ports);
    expect(result.uploaded).toBe(true);
    expect(ports.spies.verify).toHaveBeenCalledTimes(1);
    expect(result.verifyWarnings).toEqual([]);
  });

  it("'404-missing' BLOCKS (PREFLIGHT_NOT_FOUND) before build/upload", async () => {
    const ports = makePorts({ verifyResults: [okResult({ members: [member({ reason: '404-missing', status: 404 })] })] });
    await expect(publishRelease(makeInput(), ports)).rejects.toMatchObject({ code: 'PREFLIGHT_NOT_FOUND' });
    expect(ports.spies.build).not.toHaveBeenCalled();
    expect(ports.spies.put).not.toHaveBeenCalled();
  });

  it("'unsatisfied-range' BLOCKS (PREFLIGHT_UNSATISFIED)", async () => {
    const ports = makePorts({
      verifyResults: [okResult({ members: [member({ reason: 'unsatisfied-range', status: 200 })] })],
    });
    await expect(publishRelease(makeInput(), ports)).rejects.toMatchObject({ code: 'PREFLIGHT_UNSATISFIED' });
    expect(ports.spies.build).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 401 × expected-tier matrix (the showstopper fix).
// ---------------------------------------------------------------------------
describe('install-verify judge — 401 × expected accessTier (§C-4a)', () => {
  const gated: Array<AccessTier> = ['authenticated', 'licensed', 'restricted'];

  for (const tier of gated) {
    it(`401 + expected '${tier}' → PASS (exists-but-gated is normal, NOT a phantom publish)`, async () => {
      const ports = makePorts({ verifyResults: [okResult({ members: [member({ reason: '401-private', status: 401 })] })] });
      const expectedTierFor: ExpectedTierResolver = () => tier;
      const result = await publishRelease(makeInput({ expectedTierFor }), ports);
      expect(result.uploaded).toBe(true);
    });
  }

  it("401 + expected 'unknown' (resolver returns 'unknown') → PASS", async () => {
    const ports = makePorts({ verifyResults: [okResult({ members: [member({ reason: '401-private', status: 401 })] })] });
    const result = await publishRelease(makeInput({ expectedTierFor: () => 'unknown' }), ports);
    expect(result.uploaded).toBe(true);
  });

  it('401 + NO resolver injected (default unknown) → PASS (never block a licensed dep)', async () => {
    const ports = makePorts({ verifyResults: [okResult({ members: [member({ reason: '401-private', status: 401 })] })] });
    const result = await publishRelease(makeInput({ expectedTierFor: undefined }), ports);
    expect(result.uploaded).toBe(true);
  });

  it("401 + expected 'public' → BLOCK (PREFLIGHT_MISCONFIGURED_PUBLIC)", async () => {
    const ports = makePorts({ verifyResults: [okResult({ members: [member({ reason: '401-private', status: 401 })] })] });
    const expectedTierFor: ExpectedTierResolver = () => 'public';
    await expect(publishRelease(makeInput({ expectedTierFor }), ports)).rejects.toMatchObject({
      code: 'PREFLIGHT_MISCONFIGURED_PUBLIC',
    });
    expect(ports.spies.build).not.toHaveBeenCalled();
  });

  it('the resolver receives the RAW member (so it can key on name/ecosystem)', async () => {
    const ports = makePorts({ verifyResults: [okResult({ members: [member({ reason: '401-private', status: 401 })] })] });
    const seen: MemberProbe[] = [];
    const expectedTierFor: ExpectedTierResolver = (m) => {
      seen.push(m);
      return 'licensed';
    };
    await publishRelease(makeInput({ expectedTierFor }), ports);
    expect(seen).toHaveLength(1);
    expect(seen[0].name).toBe('@ist/loggable-cli');
    expect(seen[0].reason).toBe('401-private');
  });
});

// ---------------------------------------------------------------------------
// indeterminate → bounded retry → fail-closed.
// ---------------------------------------------------------------------------
describe('install-verify judge — indeterminate fail-CLOSED with bounded retry', () => {
  it('stays indeterminate → retries (default 2 → 3 attempts) then BLOCK (PREFLIGHT_INDETERMINATE)', async () => {
    const indet = okResult({ members: [member({ reason: 'indeterminate', status: 0 })] });
    // queue has a single element that repeats — always indeterminate.
    const ports = makePorts({ verifyResults: [indet] });
    await expect(publishRelease(makeInput(), ports)).rejects.toMatchObject({ code: 'PREFLIGHT_INDETERMINATE' });
    expect(ports.spies.verify).toHaveBeenCalledTimes(3); // 1 + 2 retries
    expect(ports.spies.build).not.toHaveBeenCalled();
  });

  it('respects a custom verifyRetries (0 → single attempt, immediate fail-closed)', async () => {
    const indet = okResult({ members: [member({ reason: 'indeterminate', status: 0 })] });
    const ports = makePorts({ verifyResults: [indet] });
    await expect(publishRelease(makeInput({ verifyRetries: 0 }), ports)).rejects.toMatchObject({
      code: 'PREFLIGHT_INDETERMINATE',
    });
    expect(ports.spies.verify).toHaveBeenCalledTimes(1);
  });

  it('resolves on a later attempt → PASS (retry recovered)', async () => {
    const indet = okResult({ members: [member({ reason: 'indeterminate', status: 0 })] });
    const good = okResult({ members: [member({ reason: 'ok', status: 200 })] });
    // first attempt indeterminate, second ok (queue drains, then repeats last=good).
    const ports = makePorts({ verifyResults: [indet, good] });
    const result = await publishRelease(makeInput(), ports);
    expect(result.uploaded).toBe(true);
    expect(ports.spies.verify).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// LOUD ecosystem-depth honesty — never silent-pass.
// ---------------------------------------------------------------------------
describe('install-verify judge — LOUD ecosystem-depth flag', () => {
  it('depth not full-transitive → warns (onVerifyWarn + verifyWarnings), still passes if members ok', async () => {
    const ports = makePorts({
      verifyResults: [okResult({ ecosystemDepth: 'group-install-only', closureComplete: true })],
    });
    const warns: string[] = [];
    const result = await publishRelease(makeInput({ onVerifyWarn: (m) => warns.push(m) }), ports);
    expect(result.uploaded).toBe(true);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatch(/deep transitive NOT verified for npm \(group-install-only\)/);
    expect(result.verifyWarnings).toEqual(warns);
  });

  it('closureComplete false → warns "closure incomplete"', async () => {
    const ports = makePorts({
      verifyResults: [okResult({ ecosystemDepth: 'direct-only', closureComplete: false })],
    });
    const warns: string[] = [];
    await publishRelease(makeInput({ onVerifyWarn: (m) => warns.push(m) }), ports);
    expect(warns[0]).toMatch(/closure incomplete/);
  });

  it('full-transitive + complete → NO warning', async () => {
    const ports = makePorts({ verifyResults: [okResult()] });
    const warns: string[] = [];
    const result = await publishRelease(makeInput({ onVerifyWarn: (m) => warns.push(m) }), ports);
    expect(warns).toEqual([]);
    expect(result.verifyWarnings).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Ordering + inert (backward-compatible) not-injected path.
// ---------------------------------------------------------------------------
describe('install-verify gate — ordering + inert backward-compat', () => {
  it('verify runs AFTER anonymous preflight and BEFORE tarball build', async () => {
    const ports = makePorts({ verifyResults: [okResult()] });
    await publishRelease(makeInput(), ports);
    expect(ports.spies.order).toEqual([
      'probe',
      'verify',
      'build',
      'head',
      'headers',
      'put',
      'commit',
      'tag',
      'push',
      'sync',
    ]);
  });

  it('NOT injected → inert: flow unchanged, no verify, verifyWarnings undefined', async () => {
    const ports = makePorts({ withVerifier: false });
    const result = await publishRelease(makeInput(), ports);
    expect(result.uploaded).toBe(true);
    expect(ports.spies.verify).not.toHaveBeenCalled();
    expect(result.verifyWarnings).toBeUndefined();
    expect(ports.spies.order).toEqual(['probe', 'build', 'head', 'headers', 'put', 'commit', 'tag', 'push', 'sync']);
  });

  it('injected but ecosystem/intendedPath missing → PublishGateError (L3: stable code)', async () => {
    const ports = makePorts({ verifyResults: [okResult()] });
    // L3: now a fail-loud PublishGateError with a branchable code (was a bare Error).
    await expect(
      publishRelease(makeInput({ ecosystem: undefined, intendedPath: undefined }), ports),
    ).rejects.toMatchObject({ code: 'PREFLIGHT_VERIFIER_MISCONFIGURED' });
    // message preserved (still names the missing inputs).
    await expect(
      publishRelease(makeInput({ ecosystem: undefined, intendedPath: undefined }), ports),
    ).rejects.toThrow(/ecosystem \/ intendedPath are missing/);
    // never reaches a side-effecting port.
    expect(ports.spies.build).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// M1 — fail-CLOSED on empty closure + all-or-nothing (first-block-wins).
// ---------------------------------------------------------------------------
describe('install-verify judge — M1 fail-closed on empty / mixed closures', () => {
  it('empty members [] → BLOCK (PREFLIGHT_EMPTY_CLOSURE), nothing verified', async () => {
    const ports = makePorts({ verifyResults: [okResult({ members: [] })] });
    await expect(publishRelease(makeInput(), ports)).rejects.toMatchObject({
      code: 'PREFLIGHT_EMPTY_CLOSURE',
    });
    // fail-closed BEFORE any side-effecting port.
    expect(ports.spies.build).not.toHaveBeenCalled();
    expect(ports.spies.put).not.toHaveBeenCalled();
  });

  it('mixed [ok, 404-missing] → BLOCK (all-or-nothing; first block wins)', async () => {
    const ports = makePorts({
      verifyResults: [
        okResult({
          members: [
            member({ name: '@ist/ok', reason: 'ok', status: 200 }),
            member({ name: '@ist/broken', reason: '404-missing', status: 404 }),
          ],
        }),
      ],
    });
    await expect(publishRelease(makeInput(), ports)).rejects.toMatchObject({
      code: 'PREFLIGHT_NOT_FOUND',
    });
    expect(ports.spies.build).not.toHaveBeenCalled();
  });

  it('empty-closure block fires even when depth would also warn (block precedes/overrides warn)', async () => {
    // members [] AND a non-full depth: the empty-closure BLOCK must win (no vacuous pass).
    const warns: string[] = [];
    const ports = makePorts({
      verifyResults: [okResult({ members: [], ecosystemDepth: 'group-install-only', closureComplete: false })],
    });
    await expect(
      publishRelease(makeInput({ onVerifyWarn: (m) => warns.push(m) }), ports),
    ).rejects.toMatchObject({ code: 'PREFLIGHT_EMPTY_CLOSURE' });
  });
});
