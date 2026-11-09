/**
 * Release orchestrator wiring (P4) — all-mock ports, NO real I/O.
 *
 * Coverage: happy path drives every port in order and returns the bumped
 * version; the AuthProvider is used ONLY for the upload (preflight stays
 * anonymous); a failing gate short-circuits BEFORE any side-effecting port;
 * an identical-content no-op skips the upload.
 */
import { describe, it, expect, vi } from 'vitest';
import { publishRelease } from './index.js';
import { FetchLicenseAccessAdapter } from './adapters/index.js';
import type {
  AuthProvider,
  PreflightEntry,
  ReleaseInput,
  ReleasePorts,
  TarballResult,
  VersionSpec,
} from './index.js';

const TARBALL: TarballResult = { bytes: new Uint8Array([1, 2, 3]), digest: 'sha256:deadbeef' };

function makePorts(over: {
  probeStatus?: number;
  headExists?: boolean;
  headDigest?: string;
} = {}): ReleasePorts & {
  spies: {
    probe: ReturnType<typeof vi.fn>;
    build: ReturnType<typeof vi.fn>;
    head: ReturnType<typeof vi.fn>;
    put: ReturnType<typeof vi.fn>;
    commit: ReturnType<typeof vi.fn>;
    tag: ReturnType<typeof vi.fn>;
    push: ReturnType<typeof vi.fn>;
    headers: ReturnType<typeof vi.fn>;
    sync: ReturnType<typeof vi.fn>;
    order: string[];
  };
} {
  const order: string[] = [];
  const probe = vi.fn(async () => {
    order.push('probe');
    return { status: over.probeStatus ?? 200 };
  });
  const build = vi.fn(async () => {
    order.push('build');
    return TARBALL;
  });
  const head = vi.fn(async () => {
    order.push('head');
    return { exists: over.headExists ?? false, digest: over.headDigest };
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
  const auth: AuthProvider = { headersFor: headers };
  return {
    preflightRegistry: { probe },
    genericRegistry: { headGeneric: head, putGeneric: put },
    tarball: { build },
    git: { commit, tag, push },
    auth,
    license: { syncWithDeps: sync },
    spies: { probe, build, head, put, commit, tag, push, headers, sync, order },
  };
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
    extraFiles: ['distkit.lock.json'],
    declaredSpecs: SPECS,
    closure: CLOSURE,
    artifactFiles: [{ path: 'snapshot.json', content: new Uint8Array([9]) }],
    accessTier: 'public',
    accessDeps: ['@ist/loggable-cli'],
    uploadTarget: { group: 'microwiseai', url: 'https://reg.test/' },
    ...over,
  };
}

describe('publishRelease (happy path)', () => {
  it('runs every gate/port in order and returns the bumped version', async () => {
    const ports = makePorts();
    const result = await publishRelease(makeInput(), ports);

    expect(result.nextVersion).toBe('0.2.0');
    expect(result.uploaded).toBe(true);
    expect(result.idempotency).toEqual({ action: 'upload', reason: 'absent' });
    // W8: default artifact name uses distkit's neutral container ext (.distkit.tgz).
    expect(result.artifactRef).toEqual({
      pkg: '@ist/beta',
      version: '0.2.0',
      file: 'ist-beta-0.2.0.distkit.tgz',
    });

    // Ordering: preflight → build → head → (headers → put) → commit → tag → push → sync.
    expect(ports.spies.order).toEqual([
      'probe',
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

  it('uses the AuthProvider ONLY for the upload (preflight probed anonymously)', async () => {
    const ports = makePorts();
    await publishRelease(makeInput(), ports);
    // headers resolved exactly once (the upload), not during the probe.
    expect(ports.spies.headers).toHaveBeenCalledTimes(1);
    expect(ports.spies.headers).toHaveBeenCalledWith({ group: 'microwiseai', url: 'https://reg.test/' });
    expect(ports.spies.put).toHaveBeenCalledWith(
      { pkg: '@ist/beta', version: '0.2.0', file: 'ist-beta-0.2.0.distkit.tgz' },
      TARBALL.bytes,
      { digest: TARBALL.digest, headers: { authorization: 'Bearer test' } },
    );
    // The probe target never carries credentials.
    expect(ports.spies.probe.mock.calls[0][0]).not.toHaveProperty('headers');
  });
});

describe('publishRelease (fail-loud short-circuits)', () => {
  it('exact-version violation throws BEFORE any side-effecting port runs', async () => {
    const ports = makePorts();
    await expect(
      publishRelease(makeInput({ declaredSpecs: [{ name: '@ist/x', spec: '^1.0.0' }] }), ports),
    ).rejects.toMatchObject({ code: 'EXACT_VERSION' });
    expect(ports.spies.build).not.toHaveBeenCalled();
    expect(ports.spies.commit).not.toHaveBeenCalled();
    expect(ports.spies.put).not.toHaveBeenCalled();
    expect(ports.spies.sync).not.toHaveBeenCalled();
  });

  it('a blocked preflight stops before tarball build / git / upload', async () => {
    const ports = makePorts({ probeStatus: 404 });
    await expect(publishRelease(makeInput(), ports)).rejects.toMatchObject({
      code: 'PREFLIGHT_NOT_FOUND',
    });
    expect(ports.spies.build).not.toHaveBeenCalled();
    expect(ports.spies.commit).not.toHaveBeenCalled();
    expect(ports.spies.put).not.toHaveBeenCalled();
  });

  it('a different-content artifact at the target version refuses (immutable)', async () => {
    const ports = makePorts({ headExists: true, headDigest: 'sha256:other' });
    await expect(publishRelease(makeInput(), ports)).rejects.toMatchObject({
      code: 'IMMUTABLE_PUBLISH',
    });
    expect(ports.spies.put).not.toHaveBeenCalled();
    expect(ports.spies.commit).not.toHaveBeenCalled();
  });
});

describe('publishRelease artifact filename (W8 — ecosystem-neutral)', () => {
  it('defaults to the neutral distkit container ext (.distkit.tgz), not npm .tgz', async () => {
    const ports = makePorts();
    const result = await publishRelease(makeInput(), ports);
    expect(result.artifactRef.file).toBe('ist-beta-0.2.0.distkit.tgz');
    expect(result.artifactRef.file.endsWith('.distkit.tgz')).toBe(true);
  });

  it('honors an injected artifactFileName verbatim (the primary path)', async () => {
    const ports = makePorts();
    const result = await publishRelease(makeInput({ artifactFileName: 'custom-name.tgz' }), ports);
    expect(result.artifactRef.file).toBe('custom-name.tgz');
  });
});

describe('publishRelease access-sync tier sourcing (N4 / D6)', () => {
  it('sources the access-sync tier from the manifest when accessTier is omitted', async () => {
    const ports = makePorts();
    // No explicit accessTier; the publisher's manifest declares "licensed".
    const input = makeInput({ accessTier: undefined, manifest: { accessTier: 'licensed' } });
    await publishRelease(input, ports);
    expect(ports.spies.sync).toHaveBeenCalledWith({
      pkg: '@ist/beta',
      version: '0.2.0',
      deps: ['@ist/loggable-cli'],
      accessTier: 'licensed', // flowed from manifest.accessTier
    });
  });

  it("defaults to 'public' when neither explicit accessTier nor manifest tier is present", async () => {
    const ports = makePorts();
    await publishRelease(makeInput({ accessTier: undefined, manifest: { accessTier: undefined } }), ports);
    expect(ports.spies.sync.mock.calls[0][0]).toMatchObject({ accessTier: 'public' });
    // and with no manifest at all.
    const ports2 = makePorts();
    await publishRelease(makeInput({ accessTier: undefined, manifest: undefined }), ports2);
    expect(ports2.spies.sync.mock.calls[0][0]).toMatchObject({ accessTier: 'public' });
  });

  it('an explicit accessTier overrides the manifest declaration', async () => {
    const ports = makePorts();
    await publishRelease(makeInput({ accessTier: 'restricted', manifest: { accessTier: 'licensed' } }), ports);
    expect(ports.spies.sync.mock.calls[0][0]).toMatchObject({ accessTier: 'restricted' });
  });
});

describe('publishRelease access-sync groupId forward (Layer 2a)', () => {
  it('forwards ReleaseInput.groupId (numeric) into the AccessSyncRequest → wire body.group', async () => {
    const ports = makePorts();
    await publishRelease(makeInput({ groupId: 110834981 }), ports);
    const request = ports.spies.sync.mock.calls[0][0];
    expect(request.groupId).toBe(110834981);
    // and it survives the real adapter's payload build as a numeric wire `group`.
    const payload = new FetchLicenseAccessAdapter({ token: 'p' }).buildPayload(request);
    expect(payload.group).toBe(110834981);
    expect(typeof payload.group).toBe('number');
  });

  it('omits groupId when ReleaseInput.groupId is absent (server scope fallback)', async () => {
    const ports = makePorts();
    await publishRelease(makeInput(), ports);
    const request = ports.spies.sync.mock.calls[0][0];
    expect(request.groupId).toBeUndefined();
    // the adapter then emits no `group` (server resolves the group from scope).
    const payload = new FetchLicenseAccessAdapter({ token: 'p' }).buildPayload(request);
    expect(payload).not.toHaveProperty('group');
  });
});

describe('publishRelease (idempotent no-op)', () => {
  it('skips the upload when identical content already exists', async () => {
    const ports = makePorts({ headExists: true, headDigest: TARBALL.digest });
    const result = await publishRelease(makeInput(), ports);
    expect(result.uploaded).toBe(false);
    expect(result.idempotency).toEqual({ action: 'noop', reason: 'identical', digest: TARBALL.digest });
    expect(ports.spies.put).not.toHaveBeenCalled();
    expect(ports.spies.headers).not.toHaveBeenCalled();
  });
});
