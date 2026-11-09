/**
 * License access adapter — real POST against a node:http LOCAL mock (no real
 * network). Covers payload construction, the Bearer PAT, the 201+skippedDeps
 * surfacing invariant, and the full failure map (400/401/403×2/5xx/network).
 * A DISTKIT_E2E=1 opt-in real call is defined but skipped by default (owner gate).
 */
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { syncAccess } from '../access.js';
import { AccessSyncCoordinationError } from '../errors.js';
import type { AccessSyncRequest } from '../ports.js';
import {
  FetchLicenseAccessAdapter,
  LicenseAccessRequestError,
  LicenseAccessSkippedDepsError,
  PACKAGE_ACCESS_WITH_DEPS_PATH,
  splitScopedName,
} from './license.js';

interface Captured {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** A mock license server: records the request, replies with a scripted response. */
function startMock(
  respond: (req: IncomingMessage, body: string) => { status: number; json?: unknown; text?: string },
): Promise<{ baseUrl: string; captured: Captured[]; close: () => Promise<void> }> {
  const captured: Captured[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      captured.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      const r = respond(req, body);
      res.statusCode = r.status;
      if (r.json !== undefined) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(r.json));
      } else {
        res.end(r.text ?? '');
      }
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

function req(overrides: Partial<AccessSyncRequest> = {}): AccessSyncRequest {
  return {
    pkg: '@mwd-tools/foo',
    version: '1.2.3',
    deps: [],
    accessTier: 'public',
    ...overrides,
  };
}

describe('splitScopedName', () => {
  it('splits @scope/name', () => {
    expect(splitScopedName('@mwd-tools/foo')).toEqual({ scope: '@mwd-tools', packageName: 'foo' });
  });
  it('throws BAD_REQUEST on an unscoped name', () => {
    try {
      splitScopedName('foo');
      throw new Error('expected throw');
    } catch (e) {
      expect(e).toBeInstanceOf(LicenseAccessRequestError);
      expect((e as LicenseAccessRequestError).code).toBe('BAD_REQUEST');
    }
  });
});

describe('FetchLicenseAccessAdapter payload + auth', () => {
  it('POSTs the canonical payload with a Bearer PAT to the with-deps path', async () => {
    const mock = await startMock(() => ({ status: 201, json: { totalCreated: 1 } }));
    servers.push(mock.close);
    const adapter = new FetchLicenseAccessAdapter({ token: 'PAT-xyz', baseUrl: mock.baseUrl });

    await adapter.syncWithDeps(req({ deps: ['@mwd-tools/bar', '@mwd-tools/baz'] }));

    expect(mock.captured).toHaveLength(1);
    const c = mock.captured[0];
    expect(c.method).toBe('POST');
    expect(c.url).toBe(PACKAGE_ACCESS_WITH_DEPS_PATH);
    expect(c.headers.authorization).toBe('Bearer PAT-xyz');
    expect(JSON.parse(c.body)).toEqual({
      scope: '@mwd-tools',
      packageName: 'foo',
      accessLevel: 'public',
      version: '1.2.3',
      dependencies: ['@mwd-tools/bar', '@mwd-tools/baz'],
    });
  });

  it('omits `dependencies` when deps is empty (server AUTO-resolve)', async () => {
    const mock = await startMock(() => ({ status: 201, json: {} }));
    servers.push(mock.close);
    const adapter = new FetchLicenseAccessAdapter({ token: 'p', baseUrl: mock.baseUrl });
    await adapter.syncWithDeps(req({ deps: [] }));
    expect(JSON.parse(mock.captured[0].body)).not.toHaveProperty('dependencies');
  });

  it('forwards a numeric groupId as the wire `group` (number)', async () => {
    const mock = await startMock(() => ({ status: 201, json: {} }));
    servers.push(mock.close);
    const adapter = new FetchLicenseAccessAdapter({ token: 'p', baseUrl: mock.baseUrl });
    await adapter.syncWithDeps(req({ groupId: 110834981 }));
    const payload = JSON.parse(mock.captured[0].body);
    expect(payload.group).toBe(110834981);
    expect(typeof payload.group).toBe('number');
  });

  it('omits `group` when groupId is absent (server scope fallback)', async () => {
    const mock = await startMock(() => ({ status: 201, json: {} }));
    servers.push(mock.close);
    const adapter = new FetchLicenseAccessAdapter({ token: 'p', baseUrl: mock.baseUrl });
    await adapter.syncWithDeps(req());
    expect(JSON.parse(mock.captured[0].body)).not.toHaveProperty('group');
  });

  it('omits `group` when groupId is not a finite number (NaN treated as absent)', async () => {
    const mock = await startMock(() => ({ status: 201, json: {} }));
    servers.push(mock.close);
    const adapter = new FetchLicenseAccessAdapter({ token: 'p', baseUrl: mock.baseUrl });
    await adapter.syncWithDeps(req({ groupId: Number.NaN }));
    expect(JSON.parse(mock.captured[0].body)).not.toHaveProperty('group');
  });

  it('maps accessTier straight to accessLevel (no separate tier field)', async () => {
    const mock = await startMock(() => ({ status: 201, json: {} }));
    servers.push(mock.close);
    const adapter = new FetchLicenseAccessAdapter({ token: 'p', baseUrl: mock.baseUrl });
    await adapter.syncWithDeps(req({ accessTier: 'licensed' }));
    const payload = JSON.parse(mock.captured[0].body);
    expect(payload.accessLevel).toBe('licensed');
    expect(payload).not.toHaveProperty('tier');
  });

  it('resolves the PAT via a callback source', async () => {
    const mock = await startMock(() => ({ status: 201, json: {} }));
    servers.push(mock.close);
    const adapter = new FetchLicenseAccessAdapter({
      token: async () => 'from-env',
      baseUrl: mock.baseUrl,
    });
    await adapter.syncWithDeps(req());
    expect(mock.captured[0].headers.authorization).toBe('Bearer from-env');
  });

  it('refuses an empty token fail-loud (MISSING_BEARER, no request sent)', async () => {
    const mock = await startMock(() => ({ status: 201, json: {} }));
    servers.push(mock.close);
    const adapter = new FetchLicenseAccessAdapter({ token: '', baseUrl: mock.baseUrl });
    await expect(adapter.syncWithDeps(req())).rejects.toMatchObject({ code: 'MISSING_BEARER' });
    expect(mock.captured).toHaveLength(0);
  });
});

describe('FetchLicenseAccessAdapter — 201 + skippedDeps (silent success forbidden)', () => {
  it('throws LicenseAccessSkippedDepsError even on 201 when skippedDeps is non-empty', async () => {
    const mock = await startMock(() => ({
      status: 201,
      json: { totalCreated: 1, skippedDeps: ['@other/dep'] },
    }));
    servers.push(mock.close);
    const adapter = new FetchLicenseAccessAdapter({ token: 'p', baseUrl: mock.baseUrl });
    const err = await adapter.syncWithDeps(req()).catch((e) => e);
    expect(err).toBeInstanceOf(LicenseAccessSkippedDepsError);
    expect((err as LicenseAccessSkippedDepsError).skippedDeps).toEqual(['@other/dep']);
  });

  it('treats 201 with an empty skippedDeps array as full success', async () => {
    const mock = await startMock(() => ({ status: 201, json: { skippedDeps: [] } }));
    servers.push(mock.close);
    const adapter = new FetchLicenseAccessAdapter({ token: 'p', baseUrl: mock.baseUrl });
    await expect(adapter.syncWithDeps(req())).resolves.toBeUndefined();
  });
});

describe('FetchLicenseAccessAdapter — failure map (no 404/409)', () => {
  const cases: Array<[number, unknown, string]> = [
    [400, { error: 'missing field' }, 'BAD_REQUEST'],
    [401, { error: 'MISSING_BEARER' }, 'MISSING_BEARER'],
    [403, { code: 'NAMESPACE_NOT_OWNED' }, 'NAMESPACE_NOT_OWNED'],
    [403, { code: 'OWNER_MISMATCH' }, 'OWNER_MISMATCH'],
    [500, { error: 'boom' }, 'SERVER_ERROR'],
    [418, { error: 'teapot' }, 'UNEXPECTED_STATUS'],
  ];
  for (const [status, json, code] of cases) {
    it(`maps ${status} → ${code}`, async () => {
      const mock = await startMock(() => ({ status, json }));
      servers.push(mock.close);
      const adapter = new FetchLicenseAccessAdapter({ token: 'p', baseUrl: mock.baseUrl });
      const err = (await adapter.syncWithDeps(req()).catch((e) => e)) as LicenseAccessRequestError;
      expect(err).toBeInstanceOf(LicenseAccessRequestError);
      expect(err.code).toBe(code);
      expect(err.status).toBe(status);
    });
  }

  it('maps a transport failure → NETWORK', async () => {
    // Point at a closed port (nothing listening) to force a connection error.
    const adapter = new FetchLicenseAccessAdapter({
      token: 'p',
      baseUrl: 'http://127.0.0.1:1',
    });
    const err = (await adapter.syncWithDeps(req()).catch((e) => e)) as LicenseAccessRequestError;
    expect(err).toBeInstanceOf(LicenseAccessRequestError);
    expect(err.code).toBe('NETWORK');
  });
});

describe('core syncAccess wraps adapter failures as a coordination point', () => {
  it('wraps a 201+skippedDeps into AccessSyncCoordinationError (cause preserved)', async () => {
    const mock = await startMock(() => ({ status: 201, json: { skippedDeps: ['@x/y'] } }));
    servers.push(mock.close);
    const adapter = new FetchLicenseAccessAdapter({ token: 'p', baseUrl: mock.baseUrl });
    const err = (await syncAccess(req(), adapter).catch((e) => e)) as AccessSyncCoordinationError;
    expect(err).toBeInstanceOf(AccessSyncCoordinationError);
    expect(err.code).toBe('ACCESS_SYNC');
    expect(err.cause).toBeInstanceOf(LicenseAccessSkippedDepsError);
  });

  it('wraps a 403 OWNER_MISMATCH into AccessSyncCoordinationError', async () => {
    const mock = await startMock(() => ({ status: 403, json: { code: 'OWNER_MISMATCH' } }));
    servers.push(mock.close);
    const adapter = new FetchLicenseAccessAdapter({ token: 'p', baseUrl: mock.baseUrl });
    const err = (await syncAccess(req(), adapter).catch((e) => e)) as AccessSyncCoordinationError;
    expect(err).toBeInstanceOf(AccessSyncCoordinationError);
    expect((err.cause as LicenseAccessRequestError).code).toBe('OWNER_MISMATCH');
  });
});

// ── Real E2E (owner gate) — opt-in only, skipped by default. ────────────────
const E2E = process.env.DISTKIT_E2E === '1';
describe.skipIf(!E2E)('license access-sync REAL e2e (DISTKIT_E2E=1)', () => {
  it('registers @mwd-tools public access against the real license API', async () => {
    const token = process.env.DISTKIT_GITLAB_PAT;
    if (!token) throw new Error('DISTKIT_E2E=1 requires DISTKIT_GITLAB_PAT to be set.');
    const adapter = new FetchLicenseAccessAdapter({ token }); // real base URL default
    await adapter.syncWithDeps(
      req({ pkg: '@mwd-tools/distkit-e2e-probe', version: '0.0.0', accessTier: 'public' }),
    );
  });
});
