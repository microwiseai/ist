/**
 * GitLab read-only adapter (ADR0005 P2 / D-2.1) driven by a STUB `fetch` (NO real
 * network). Proves: author-parameterized base url + PAT (no gitlab.com bundled),
 * getProject/getTags/getPackument mapping, fail-loud on non-2xx, and the enrich
 * projection (visibility→accessTier, namespaceId→groupId).
 */
import { describe, it, expect } from 'vitest';
import {
  createFetchGitLabApiPort,
  createGitLabEnrich,
  GitLabApiError,
  type FetchGitLabApiOptions,
} from './gitlab.js';
import type { GitLabApiPort } from '../index.js';

/** A stub `fetch` over a fixed URL→(status, json) table. Records the calls. */
function stubFetch(
  table: Record<string, { status?: number; json?: unknown; text?: string }>,
): { fetchImpl: typeof fetch; calls: Array<{ url: string; headers: Record<string, string> }> } {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, headers: (init?.headers ?? {}) as Record<string, string> });
    const hit = table[u];
    if (!hit) {
      return { ok: false, status: 404, statusText: 'Not Found', async text() { return 'no route'; }, async json() { return {}; } } as unknown as Response;
    }
    const status = hit.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: 'stub',
      async text() { return hit.text ?? ''; },
      async json() { return hit.json ?? {}; },
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const BASE = 'https://gl.example.com';

function port(
  table: Record<string, { status?: number; json?: unknown; text?: string }>,
  extra?: Partial<FetchGitLabApiOptions>,
): { p: GitLabApiPort; calls: Array<{ url: string; headers: Record<string, string> }> } {
  const { fetchImpl, calls } = stubFetch(table);
  const p = createFetchGitLabApiPort({ baseUrl: BASE, token: 'PAT-xyz', fetchImpl, ...extra });
  return { p, calls };
}

describe('createFetchGitLabApiPort.getProject', () => {
  it('maps id/path/visibility/namespaceId + sends PRIVATE-TOKEN + no host bundled', async () => {
    const { p, calls } = port({
      [`${BASE}/api/v4/projects/microwiseai%2Fbeta`]: {
        json: { id: 42, path_with_namespace: 'microwiseai/beta', visibility: 'private', namespace: { id: 110834981 } },
      },
    });
    const proj = await p.getProject('microwiseai/beta');
    expect(proj).toEqual({ id: 42, path: 'microwiseai/beta', visibility: 'private', namespaceId: 110834981 });
    // author-parameterized: url is built from the INJECTED base, PAT is a PRIVATE-TOKEN header.
    expect(calls[0].url).toBe(`${BASE}/api/v4/projects/microwiseai%2Fbeta`);
    expect(calls[0].headers['PRIVATE-TOKEN']).toBe('PAT-xyz');
    expect(calls[0].url.includes('gitlab.com')).toBe(false);
  });

  it('namespaceId absent ⇒ omitted (not null/NaN)', async () => {
    const { p } = port({
      [`${BASE}/api/v4/projects/g%2Fp`]: { json: { id: 7, path_with_namespace: 'g/p', visibility: 'public' } },
    });
    const proj = await p.getProject('g/p');
    expect(proj).toEqual({ id: 7, path: 'g/p', visibility: 'public' });
    expect('namespaceId' in proj).toBe(false);
  });

  it('FAIL-LOUD: non-2xx surfaces as GitLabApiError', async () => {
    const { p } = port({ [`${BASE}/api/v4/projects/g%2Fx`]: { status: 403, text: 'forbidden' } });
    await expect(p.getProject('g/x')).rejects.toBeInstanceOf(GitLabApiError);
  });

  it('FAIL-LOUD: malformed project (no numeric id)', async () => {
    const { p } = port({ [`${BASE}/api/v4/projects/g%2Fp`]: { json: { path: 'g/p' } } });
    await expect(p.getProject('g/p')).rejects.toThrow(/no numeric id/);
  });
});

describe('createFetchGitLabApiPort.getTags', () => {
  it('maps tag names, ignoring malformed entries', async () => {
    const { p } = port({
      [`${BASE}/api/v4/projects/42/repository/tags`]: { json: [{ name: 'v1.0.0' }, { name: 'v1.1.0' }, { nope: true }] },
    });
    expect(await p.getTags(42)).toEqual([{ name: 'v1.0.0' }, { name: 'v1.1.0' }]);
  });

  it('FAIL-LOUD: non-array response', async () => {
    const { p } = port({ [`${BASE}/api/v4/projects/42/repository/tags`]: { json: { oops: 1 } } });
    await expect(p.getTags(42)).rejects.toThrow(/not an array/);
  });
});

describe('createFetchGitLabApiPort.getPackument', () => {
  it('reads the GitLab npm registry packument (defaults dist-tags/versions)', async () => {
    const { p, calls } = port({
      [`${BASE}/api/v4/packages/npm/@x%2fa`]: { json: { 'dist-tags': { latest: '1.2.0' }, versions: { '1.2.0': {} } } },
    });
    const pack = await p.getPackument('@x/a');
    expect(pack['dist-tags']).toEqual({ latest: '1.2.0' });
    expect(pack.versions).toEqual({ '1.2.0': {} });
    expect(calls[0].url).toBe(`${BASE}/api/v4/packages/npm/@x%2fa`);
  });
});

describe('createFetchGitLabApiPort — no token', () => {
  it('omits PRIVATE-TOKEN header for anonymous reads', async () => {
    const { fetchImpl, calls } = stubFetch({
      [`${BASE}/api/v4/projects/g%2Fp`]: { json: { id: 1, path_with_namespace: 'g/p', visibility: 'public' } },
    });
    const p = createFetchGitLabApiPort({ baseUrl: BASE, fetchImpl });
    await p.getProject('g/p');
    expect('PRIVATE-TOKEN' in calls[0].headers).toBe(false);
  });
});

describe('createGitLabEnrich', () => {
  it('public visibility → accessTier public + groupId from namespaceId', async () => {
    const { p } = port({
      [`${BASE}/api/v4/projects/g%2Fpub`]: { json: { id: 5, path_with_namespace: 'g/pub', visibility: 'public', namespace: { id: 900 } } },
    });
    const enrich = createGitLabEnrich(p);
    expect(await enrich('g/pub', '1.0.0')).toEqual({ accessTier: 'public', groupId: 900 });
  });

  it('private/internal visibility → accessTier authenticated', async () => {
    const priv = port({ [`${BASE}/api/v4/projects/g%2Fpriv`]: { json: { id: 6, path_with_namespace: 'g/priv', visibility: 'private', namespace: { id: 901 } } } });
    expect(await createGitLabEnrich(priv.p)('g/priv', '1.0.0')).toEqual({ accessTier: 'authenticated', groupId: 901 });
    const intl = port({ [`${BASE}/api/v4/projects/g%2Fint`]: { json: { id: 7, path_with_namespace: 'g/int', visibility: 'internal' } } });
    expect(await createGitLabEnrich(intl.p)('g/int', '1.0.0')).toEqual({ accessTier: 'authenticated' });
  });
});
