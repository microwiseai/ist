/**
 * routing-matrix transport binding (ADR0005 P2 / §A-3) — ADDITIVE + INERT.
 * Proves: transportBinding is attached ONLY on `our-proxy` when a `proxy` input is
 * supplied; every other row (public / gitlab / our-proxy WITHOUT proxy input) leaves
 * it absent (undefined) — existing directives unchanged. The token itself is never
 * carried (only an opaque tokenIdentityRef).
 */
import { describe, it, expect } from 'vitest';
import { resolveInstallDirective } from './index.js';
import type { AccessTier } from '@microwiseai/distkit-schema';

describe('transportBinding — attached only for our-proxy + proxy input', () => {
  it('our-proxy + proxy input ⇒ transportBinding carrying proxyRef/endpoint/tokenIdentityRef/group', () => {
    const d = resolveInstallDirective({
      resolvedFrom: 'our-proxy',
      accessTier: 'licensed',
      ecosystem: 'npm',
      proxy: { proxyRef: 'gl-main', endpoint: 'https://proxy.example/npm/', tokenIdentityRef: 'id:ci-bot', group: 'microwiseai' },
    });
    expect(d.urlSource).toBe('proxy');
    expect(d.tokenRequirement).toBe('entitlement'); // unchanged tier bifurcation
    expect(d.transportBinding).toEqual({
      proxyRef: 'gl-main',
      endpoint: 'https://proxy.example/npm/',
      tokenIdentityRef: 'id:ci-bot',
      group: 'microwiseai',
    });
  });

  it('our-proxy + generic (0.5.2) + proxy input ⇒ transportBinding present, installer glpkg', () => {
    const d = resolveInstallDirective({
      resolvedFrom: 'our-proxy',
      accessTier: 'public',
      ecosystem: 'generic',
      proxy: { proxyRef: 'gl-main', endpoint: 'https://proxy.example/generic/', group: 'microwiseai' },
    });
    expect(d.urlSource).toBe('proxy');
    expect(d.tokenRequirement).toBe('none');
    expect(d.installer).toBe('glpkg');
    expect(d.canonicalUrl).toBeNull();
    expect(d.transportBinding).toEqual({
      proxyRef: 'gl-main',
      endpoint: 'https://proxy.example/generic/',
      group: 'microwiseai',
    });
  });

  it('public proxy (no tokenIdentityRef) ⇒ binding omits tokenIdentityRef', () => {
    const d = resolveInstallDirective({
      resolvedFrom: 'our-proxy',
      accessTier: 'public',
      ecosystem: 'npm',
      proxy: { proxyRef: 'gl-pub', endpoint: 'https://proxy.example/npm/', group: 'microwiseai' },
    });
    expect(d.tokenRequirement).toBe('none');
    expect(d.transportBinding).toEqual({ proxyRef: 'gl-pub', endpoint: 'https://proxy.example/npm/', group: 'microwiseai' });
    expect('tokenIdentityRef' in d.transportBinding!).toBe(false);
  });
});

describe('transportBinding — INERT for every other row', () => {
  it('our-proxy WITHOUT a proxy input ⇒ no transportBinding (byte-identical directive)', () => {
    const d = resolveInstallDirective({ resolvedFrom: 'our-proxy', accessTier: 'licensed', ecosystem: 'npm' });
    expect(d.transportBinding).toBeUndefined();
    expect('transportBinding' in d).toBe(false);
    // the pre-existing directive shape is unchanged.
    expect(d).toEqual({ tokenRequirement: 'entitlement', urlSource: 'proxy', installer: 'npm', canonicalUrl: null });
  });

  it('public + gitlab origins never carry a transportBinding even if a proxy input is (spuriously) passed', () => {
    const tiers: AccessTier[] = ['public', 'authenticated', 'licensed', 'restricted'];
    for (const tier of tiers) {
      const pub = resolveInstallDirective({ resolvedFrom: 'npmjs-public', accessTier: tier, ecosystem: 'npm' });
      expect(pub.transportBinding).toBeUndefined();
    }
    const gl = resolveInstallDirective({
      resolvedFrom: 'gitlab-direct',
      accessTier: 'restricted',
      ecosystem: 'npm',
      // A proxy input on a non-proxy origin is ignored (inert) — never attached.
      proxy: { proxyRef: 'x', endpoint: 'y' },
    });
    expect(gl.transportBinding).toBeUndefined();
    // gitlab-registry + generic (0.5.2) is likewise a non-proxy origin — inert.
    const glr = resolveInstallDirective({
      resolvedFrom: 'gitlab-registry',
      accessTier: 'restricted',
      ecosystem: 'generic',
      proxy: { proxyRef: 'x', endpoint: 'y' },
    });
    expect(glr.transportBinding).toBeUndefined();
  });
});
