/**
 * Generic registry adapter — against node:http LOCAL mocks (no real network).
 * Verifies the read-proxy HEAD path, the GitLab publish path (project-id derived
 * from a group path → PUT /projects/:id/packages/generic/...), the publish-host
 * ≠ read-host split, and the digest-header read. A DISTKIT_E2E stub is skipped.
 */
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { GenericArtifactRef } from '../ports.js';
import {
  FetchGenericRegistryAdapter,
  genericArtifactPath,
  gitlabGenericArtifactUrl,
  makeGitlabGenericPutResolver,
  resolveGitlabProjectIdByPath,
} from './generic.js';

interface Captured {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

type Handler = (req: IncomingMessage, url: string) => { status: number; headers?: Record<string, string>; body?: string };

function startMock(handler: Handler): Promise<{ baseUrl: string; captured: Captured[]; close: () => Promise<void> }> {
  const captured: Captured[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      captured.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks),
      });
      const r = handler(req, req.url ?? '');
      res.statusCode = r.status;
      for (const [k, v] of Object.entries(r.headers ?? {})) res.setHeader(k, v);
      res.end(r.body ?? '');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        captured,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

const servers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of servers.splice(0)) await close();
});

const ref: GenericArtifactRef = { pkg: '@mwd-tools/foo', version: '1.0.0', file: 'foo-1.0.0.tgz' };

describe('genericArtifactPath contract', () => {
  it('encodes each segment', () => {
    expect(genericArtifactPath(ref)).toBe('/generic/%40mwd-tools%2Ffoo/1.0.0/foo-1.0.0.tgz');
  });
});

describe('FetchGenericRegistryAdapter.headGeneric (read proxy)', () => {
  it('200 → exists:true, reads the digest header when configured', async () => {
    const mock = await startMock(() => ({
      status: 200,
      headers: { 'x-checksum-sha256': 'sha256:abc' },
    }));
    servers.push(mock.close);
    const adapter = new FetchGenericRegistryAdapter({
      resolveUrl: (r) => `${mock.baseUrl}${genericArtifactPath(r)}`,
      digestHeader: 'x-checksum-sha256',
    });
    expect(await adapter.headGeneric(ref)).toEqual({ exists: true, digest: 'sha256:abc' });
    expect(mock.captured[0].method).toBe('HEAD');
  });

  it('404 → exists:false', async () => {
    const mock = await startMock(() => ({ status: 404 }));
    servers.push(mock.close);
    const adapter = new FetchGenericRegistryAdapter({
      resolveUrl: (r) => `${mock.baseUrl}${genericArtifactPath(r)}`,
    });
    expect(await adapter.headGeneric(ref)).toEqual({ exists: false });
  });

  it('other status → throws (never guesses absent)', async () => {
    const mock = await startMock(() => ({ status: 500 }));
    servers.push(mock.close);
    const adapter = new FetchGenericRegistryAdapter({
      resolveUrl: (r) => `${mock.baseUrl}${genericArtifactPath(r)}`,
    });
    await expect(adapter.headGeneric(ref)).rejects.toThrow(/status 500/);
  });
});

describe('resolveGitlabProjectIdByPath (group path → numeric id)', () => {
  it('GETs /projects/{urlencoded path} and reads .id', async () => {
    const mock = await startMock(() => ({ status: 200, body: JSON.stringify({ id: 12345 }) }));
    servers.push(mock.close);
    const id = await resolveGitlabProjectIdByPath('microwiseai/distkit', {
      gitlabApiBase: `${mock.baseUrl}/api/v4`,
      token: 'PAT',
    });
    expect(id).toBe(12345);
    expect(mock.captured[0].url).toBe('/api/v4/projects/microwiseai%2Fdistkit');
    expect(mock.captured[0].headers.authorization).toBe('Bearer PAT');
  });

  it('throws on non-2xx', async () => {
    const mock = await startMock(() => ({ status: 404 }));
    servers.push(mock.close);
    await expect(
      resolveGitlabProjectIdByPath('x/y', { gitlabApiBase: `${mock.baseUrl}/api/v4`, token: 'p' }),
    ).rejects.toThrow(/status 404/);
  });

  it('throws when id is missing/non-integer', async () => {
    const mock = await startMock(() => ({ status: 200, body: JSON.stringify({ id: 'nope' }) }));
    servers.push(mock.close);
    await expect(
      resolveGitlabProjectIdByPath('x/y', { gitlabApiBase: `${mock.baseUrl}/api/v4`, token: 'p' }),
    ).rejects.toThrow(/no integer "id"/);
  });
});

describe('gitlabGenericArtifactUrl', () => {
  it('builds the /projects/:id/packages/generic/... path', () => {
    expect(gitlabGenericArtifactUrl('https://gitlab.com/api/v4', 42, ref)).toBe(
      'https://gitlab.com/api/v4/projects/42/packages/generic/%40mwd-tools%2Ffoo/1.0.0/foo-1.0.0.tgz',
    );
  });
});

describe('putGeneric — publish host (GitLab) ≠ read host (proxy)', () => {
  it('resolves the project id once, then PUTs to the GitLab generic URL with auth headers', async () => {
    // Single mock server plays the GitLab API for both the id lookup and the PUT.
    const mock = await startMock((_req, url) => {
      if (url.startsWith('/api/v4/projects/') && url.includes('%2F') && !url.includes('/packages/')) {
        return { status: 200, body: JSON.stringify({ id: 777 }) };
      }
      return { status: 201 }; // the generic PUT
    });
    servers.push(mock.close);

    const putResolver = makeGitlabGenericPutResolver({
      gitlabApiBase: `${mock.baseUrl}/api/v4`,
      groupPath: 'microwiseai/distkit',
      token: 'PUT-PAT',
    });
    const adapter = new FetchGenericRegistryAdapter({
      resolveUrl: (r) => `${mock.baseUrl}/READ${genericArtifactPath(r)}`, // proxy read host
      resolvePutUrl: putResolver, // GitLab publish host
    });

    await adapter.putGeneric(ref, new Uint8Array([1, 2, 3]), {
      digest: 'sha256:abc',
      headers: { Authorization: 'Bearer PUT-PAT' },
    });
    // Second artifact re-uses the memoized project id (no second id lookup).
    await adapter.putGeneric(
      { ...ref, file: 'foo-1.0.0-second.tgz' },
      new Uint8Array([9]),
      { digest: 'sha256:def', headers: { Authorization: 'Bearer PUT-PAT' } },
    );

    const idLookups = mock.captured.filter((c) => c.method === 'GET');
    const puts = mock.captured.filter((c) => c.method === 'PUT');
    expect(idLookups).toHaveLength(1); // memoized
    expect(puts).toHaveLength(2);
    expect(puts[0].url).toBe(
      '/api/v4/projects/777/packages/generic/%40mwd-tools%2Ffoo/1.0.0/foo-1.0.0.tgz',
    );
    expect(puts[0].headers.authorization).toBe('Bearer PUT-PAT');
    expect(puts[0].body).toEqual(Buffer.from([1, 2, 3]));
  });

  it('throws on a non-2xx PUT', async () => {
    const mock = await startMock(() => ({ status: 403 }));
    servers.push(mock.close);
    const adapter = new FetchGenericRegistryAdapter({
      resolveUrl: (r) => `${mock.baseUrl}${genericArtifactPath(r)}`,
    });
    await expect(
      adapter.putGeneric(ref, new Uint8Array([1]), { digest: 'd', headers: {} }),
    ).rejects.toThrow(/status 403/);
  });
});

// ── Real E2E (owner gate) — opt-in only, skipped by default. ────────────────
const E2E = process.env.DISTKIT_E2E === '1';
describe.skipIf(!E2E)('generic publish REAL e2e (DISTKIT_E2E=1)', () => {
  it('resolves the real project id and uploads a probe artifact', async () => {
    const token = process.env.DISTKIT_GITLAB_PAT;
    const groupPath = process.env.DISTKIT_E2E_GROUP_PATH;
    if (!token || !groupPath) {
      throw new Error('DISTKIT_E2E=1 requires DISTKIT_GITLAB_PAT and DISTKIT_E2E_GROUP_PATH.');
    }
    const putResolver = makeGitlabGenericPutResolver({
      gitlabApiBase: 'https://gitlab.com/api/v4',
      groupPath,
      token,
    });
    const adapter = new FetchGenericRegistryAdapter({
      resolveUrl: (r) => `https://gitlab.com/api/v4${genericArtifactPath(r)}`,
      resolvePutUrl: putResolver,
    });
    await adapter.putGeneric(
      { pkg: 'distkit-e2e', version: '0.0.0', file: 'probe.txt' },
      new Uint8Array([1]),
      { digest: 'sha256:probe', headers: { Authorization: `Bearer ${token}` } },
    );
  });
});
