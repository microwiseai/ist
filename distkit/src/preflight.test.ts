/**
 * Publish gates: exact-version + anonymous preflight closure (P4).
 *
 * Coverage (each fail-loud branch):
 *   - exact-version: passes exact, REJECTS range/latest (no bypass).
 *   - preflight: 401, 404, other-status, unsatisfied range, tag→prerelease promotion.
 *   - preflight: happy path probes anonymously (no auth) and passes.
 */
import { describe, it, expect, vi } from 'vitest';
import { assertExactVersions, preflightClosure } from './index.js';
import { PublishGateError } from './index.js';
import type { PreflightEntry, PreflightRegistryPort, ProbeResult } from './index.js';

const URL = 'https://registry.example.test/';

/** A mock preflight registry that returns a fixed status per package name. */
function mockRegistry(statusByName: Record<string, number>, fallback = 200): {
  port: PreflightRegistryPort;
  probe: ReturnType<typeof vi.fn>;
} {
  const probe = vi.fn(async ({ name }: { name: string }): Promise<ProbeResult> => ({
    status: statusByName[name] ?? fallback,
  }));
  return { port: { probe }, probe };
}

describe('assertExactVersions (exact-version gate)', () => {
  it('passes when every spec is a single exact semver', () => {
    expect(() =>
      assertExactVersions([
        { name: '@ist/a', spec: '1.2.3' },
        { name: '@ist/b', spec: '0.0.1' },
      ]),
    ).not.toThrow();
  });

  it('REJECTS a range spec (no --allow-ranges bypass)', () => {
    try {
      assertExactVersions([{ name: '@ist/a', spec: '^1.2.3', declaredBy: 'dependencies' }]);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(PublishGateError);
      expect((err as PublishGateError).code).toBe('EXACT_VERSION');
      expect((err as Error).message).toContain('dependencies');
    }
  });

  it('REJECTS a dist-tag spec (latest)', () => {
    expect(() => assertExactVersions([{ name: '@ist/a', spec: 'latest' }])).toThrow(
      PublishGateError,
    );
  });
});

describe('preflightClosure (anonymous token-less)', () => {
  const entry = (over: Partial<PreflightEntry> = {}): PreflightEntry => ({
    name: '@ist/a',
    version: '1.2.3',
    url: URL,
    group: 'microwiseai',
    ...over,
  });

  it('passes when all probes are 2xx and probes ANONYMOUSLY (no auth arg)', async () => {
    const { port, probe } = mockRegistry({}, 200);
    await expect(preflightClosure([entry(), entry({ name: '@ist/b' })], port)).resolves.toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(2);
    // The probe target carries routing only — no token/credential field exists.
    expect(probe.mock.calls[0][0]).toEqual({
      name: '@ist/a',
      version: '1.2.3',
      url: URL,
      group: 'microwiseai',
    });
  });

  it('BLOCKS on 401 (private/hidden to first user)', async () => {
    const { port } = mockRegistry({ '@ist/a': 401 });
    await expect(preflightClosure([entry()], port)).rejects.toMatchObject({
      code: 'PREFLIGHT_UNAUTHORIZED',
    });
  });

  it('BLOCKS on 404 (unpublished / phantom pin)', async () => {
    const { port } = mockRegistry({ '@ist/a': 404 });
    await expect(preflightClosure([entry()], port)).rejects.toMatchObject({
      code: 'PREFLIGHT_NOT_FOUND',
    });
  });

  it('BLOCKS on any other non-2xx status', async () => {
    const { port } = mockRegistry({ '@ist/a': 500 });
    await expect(preflightClosure([entry()], port)).rejects.toMatchObject({
      code: 'PREFLIGHT_STATUS',
    });
  });

  it('BLOCKS on an unsatisfied range (resolved version outside requestedSpec)', async () => {
    const { port } = mockRegistry({}, 200);
    await expect(
      preflightClosure([entry({ version: '2.0.0', requestedSpec: '^1.2.0' })], port),
    ).rejects.toMatchObject({ code: 'PREFLIGHT_UNSATISFIED' });
  });

  it('BLOCKS on an unverifiable (unsupported) range — fail-loud, not waved through', async () => {
    const { port } = mockRegistry({}, 200);
    await expect(
      preflightClosure([entry({ version: '1.2.3', requestedSpec: '1.2.x' })], port),
    ).rejects.toMatchObject({ code: 'PREFLIGHT_UNSATISFIED' });
  });

  it('BLOCKS on a tag→prerelease promotion (latest resolved to a prerelease)', async () => {
    const { port } = mockRegistry({}, 200);
    await expect(
      preflightClosure([entry({ version: '1.2.4-beta.0', requestedSpec: 'latest' })], port),
    ).rejects.toMatchObject({ code: 'PREFLIGHT_PRERELEASE' });
  });

  it('accepts a tag that resolved to a STABLE version', async () => {
    const { port } = mockRegistry({}, 200);
    await expect(
      preflightClosure([entry({ version: '1.2.4', requestedSpec: 'latest' })], port),
    ).resolves.toBeUndefined();
  });

  it('surfaces the FIRST failure (fail-fast, deterministic)', async () => {
    const { port, probe } = mockRegistry({ '@ist/b': 404 });
    // @ist/a ok(200), @ist/b 404 → the 404 is surfaced; probing stops there.
    await expect(
      preflightClosure([entry({ name: '@ist/a' }), entry({ name: '@ist/b' }), entry({ name: '@ist/c' })], port),
    ).rejects.toMatchObject({ code: 'PREFLIGHT_NOT_FOUND' });
    expect(probe).toHaveBeenCalledTimes(2); // stopped after @ist/b
  });
});
