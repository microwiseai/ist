/**
 * Preflight adapter — anonymous HEAD-first probe against a node:http LOCAL mock.
 * Verifies raw-status passthrough (200/401/404), the HEAD default (+GET option),
 * and the structural-anonymity invariant: NO Authorization header is ever sent,
 * and the adapter has no AuthProvider seam to attach one. Wires through core's
 * preflightClosure to confirm the 401=forbidden / 404=not-found mapping.
 */
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { preflightClosure, type PreflightEntry } from '../preflight.js';
import { PublishGateError } from '../errors.js';
import type { ProbeTarget } from '../ports.js';
import { FetchPreflightRegistryAdapter } from './preflight.js';

interface Captured {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
}

function startMock(status: number): Promise<{ baseUrl: string; captured: Captured[]; close: () => Promise<void> }> {
  const captured: Captured[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    captured.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
    res.statusCode = status;
    res.end();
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

const target: ProbeTarget = { name: '@mwd-tools/foo', version: '1.0.0', url: 'ignored', group: '@mwd-tools' };

describe('FetchPreflightRegistryAdapter (anonymous HEAD-first)', () => {
  for (const status of [200, 401, 404]) {
    it(`returns raw status ${status}`, async () => {
      const mock = await startMock(status);
      servers.push(mock.close);
      const adapter = new FetchPreflightRegistryAdapter({
        probeUrl: (t) => `${mock.baseUrl}/probe/${encodeURIComponent(t.name)}/${t.version}`,
      });
      expect(await adapter.probe(target)).toEqual({ status });
    });
  }

  it('uses HEAD by default and NEVER sends an Authorization header', async () => {
    const mock = await startMock(200);
    servers.push(mock.close);
    const adapter = new FetchPreflightRegistryAdapter({ probeUrl: () => `${mock.baseUrl}/x` });
    await adapter.probe(target);
    expect(mock.captured[0].method).toBe('HEAD');
    expect(mock.captured[0].headers.authorization).toBeUndefined();
  });

  it('supports an explicit GET method', async () => {
    const mock = await startMock(200);
    servers.push(mock.close);
    const adapter = new FetchPreflightRegistryAdapter({
      probeUrl: () => `${mock.baseUrl}/x`,
      method: 'GET',
    });
    await adapter.probe(target);
    expect(mock.captured[0].method).toBe('GET');
    expect(mock.captured[0].headers.authorization).toBeUndefined();
  });
});

describe('preflightClosure ← real adapter (semantic mapping lives in core)', () => {
  const entry: PreflightEntry = { name: '@mwd-tools/foo', version: '1.0.0', url: 'ignored', group: '@mwd-tools' };

  it('200 → passes', async () => {
    const mock = await startMock(200);
    servers.push(mock.close);
    const adapter = new FetchPreflightRegistryAdapter({ probeUrl: () => `${mock.baseUrl}/x` });
    await expect(preflightClosure([entry], adapter)).resolves.toBeUndefined();
  });

  it('401 → PREFLIGHT_UNAUTHORIZED (exists-forbidden)', async () => {
    const mock = await startMock(401);
    servers.push(mock.close);
    const adapter = new FetchPreflightRegistryAdapter({ probeUrl: () => `${mock.baseUrl}/x` });
    const err = (await preflightClosure([entry], adapter).catch((e) => e)) as PublishGateError;
    expect(err).toBeInstanceOf(PublishGateError);
    expect(err.code).toBe('PREFLIGHT_UNAUTHORIZED');
  });

  it('404 → PREFLIGHT_NOT_FOUND', async () => {
    const mock = await startMock(404);
    servers.push(mock.close);
    const adapter = new FetchPreflightRegistryAdapter({ probeUrl: () => `${mock.baseUrl}/x` });
    const err = (await preflightClosure([entry], adapter).catch((e) => e)) as PublishGateError;
    expect(err.code).toBe('PREFLIGHT_NOT_FOUND');
  });
});
