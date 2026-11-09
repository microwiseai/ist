import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildProxyTarballHeaders, downloadTarballViaProxy } from '../lib.js';

describe('buildProxyTarballHeaders (SKIT_TARBALL_BEARER, default OFF)', () => {
  it('flag unset → identical to legacy: only X-Session-Id, even with a token present', () => {
    expect(buildProxyTarballHeaders('sid-1', { IST_SESSION_TOKEN: 'tok' })).toEqual({
      'X-Session-Id': 'sid-1',
    });
    expect(buildProxyTarballHeaders(undefined, { IST_SESSION_TOKEN: 'tok' })).toEqual({});
  });

  it('flag set to anything other than "1" → no Bearer', () => {
    expect(
      buildProxyTarballHeaders(undefined, { SKIT_TARBALL_BEARER: 'true', IST_SESSION_TOKEN: 'tok' })
    ).toEqual({});
  });

  it('flag=1 but empty/missing token → no Bearer', () => {
    expect(buildProxyTarballHeaders(undefined, { SKIT_TARBALL_BEARER: '1' })).toEqual({});
    expect(
      buildProxyTarballHeaders(undefined, { SKIT_TARBALL_BEARER: '1', IST_SESSION_TOKEN: '' })
    ).toEqual({});
  });

  it('flag=1 + token → Bearer added, X-Session-Id kept', () => {
    expect(
      buildProxyTarballHeaders('sid-1', { SKIT_TARBALL_BEARER: '1', IST_SESSION_TOKEN: 'istsg_x' })
    ).toEqual({ 'X-Session-Id': 'sid-1', Authorization: 'Bearer istsg_x' });
  });
});

describe('downloadTarballViaProxy sends Bearer only when opted in', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    vi.unstubAllGlobals();
  });

  async function capture(env: Record<string, string | undefined>): Promise<Record<string, string>> {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    let seen: Record<string, string> = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { headers: Record<string, string> }) => {
        seen = init.headers;
        return new Response(null, { status: 401 });
      })
    );
    const dir = await mkdtemp(join(tmpdir(), 'skit-bearer-'));
    try {
      const out = await downloadTarballViaProxy('@ist/x-kit', '1.0.0', dir, 'sid');
      expect(out).toMatchObject({ outcome: 'denied', status: 401 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    return seen;
  }

  it('unset → no Authorization header (unchanged behavior)', async () => {
    const h = await capture({ SKIT_TARBALL_BEARER: undefined, IST_SESSION_TOKEN: 'tok' });
    expect(h).toEqual({ 'X-Session-Id': 'sid' });
  });

  it('SKIT_TARBALL_BEARER=1 → Authorization: Bearer', async () => {
    const h = await capture({ SKIT_TARBALL_BEARER: '1', IST_SESSION_TOKEN: 'tok' });
    expect(h).toEqual({ 'X-Session-Id': 'sid', Authorization: 'Bearer tok' });
  });
});
