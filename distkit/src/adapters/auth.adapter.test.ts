/**
 * Auth provider adapters: anonymous → {}, bearer/env → header, fail-loud on empty.
 */
import { describe, expect, it } from 'vitest';
import { AnonymousAuth, BearerTokenAuth, EnvTokenAuth } from './auth.js';

describe('AnonymousAuth', () => {
  it('always returns no headers (token-less public path)', () => {
    expect(new AnonymousAuth().headersFor({})).toEqual({});
    expect(new AnonymousAuth().headersFor({ group: 'g', url: 'u' })).toEqual({});
  });
});

describe('BearerTokenAuth', () => {
  it('emits a Bearer header from a literal token', async () => {
    const h = await new BearerTokenAuth('tok123').headersFor({});
    expect(h).toEqual({ Authorization: 'Bearer tok123' });
  });

  it('resolves the token via a per-target callback', async () => {
    const auth = new BearerTokenAuth((t) => `tok-${t.group}`);
    expect(await auth.headersFor({ group: 'acme' })).toEqual({ Authorization: 'Bearer tok-acme' });
  });

  it('supports a custom scheme + header', async () => {
    const auth = new BearerTokenAuth('k', { scheme: 'Token', header: 'X-Auth' });
    expect(await auth.headersFor({})).toEqual({ 'X-Auth': 'Token k' });
  });

  it('refuses an empty token (fail-loud)', async () => {
    await expect(new BearerTokenAuth('').headersFor({})).rejects.toThrow(/empty token/i);
  });
});

describe('EnvTokenAuth', () => {
  it('reads the injected env var into a Bearer header', () => {
    const auth = new EnvTokenAuth('MY_TOKEN', { env: { MY_TOKEN: 'abc' } });
    expect(auth.headersFor({})).toEqual({ Authorization: 'Bearer abc' });
  });

  it('throws when the env var is unset (no silent anonymous downgrade)', () => {
    const auth = new EnvTokenAuth('MISSING', { env: {} });
    expect(() => auth.headersFor({})).toThrow(/unset\/empty/i);
  });
});
