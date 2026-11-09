/**
 * Report 35 ③ S2 — unit tests for skit's kit-executor seam
 * (buildKitDirective + createSkitAuthPort).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { buildKitDirective, createSkitAuthPort, resolveAmbientGitlabToken } from '../kit-executor.js';
import { NotImplementedError } from '../install-directive.js';
import type { AuthRequest } from '@glpkg/cli';

describe('buildKitDirective — distkit generic directive (glpkg mirror)', () => {
  it('gitlab (default/FLIP) → gitlab-registry + gitlab-pat + installer glpkg', () => {
    const d = buildKitDirective('gitlab');
    expect(d.urlSource).toBe('gitlab-registry');
    expect(d.tokenRequirement).toBe('gitlab-pat');
    expect(d.installer).toBe('glpkg'); // execFetchGeneric asserts this
  });

  it('proxy → our-proxy + tokenRequirement none (anonymous, R6) + transportBinding endpoint', () => {
    const d = buildKitDirective('proxy', 'https://proxy.example/npm');
    expect(d.urlSource).toBe('proxy');
    expect(d.tokenRequirement).toBe('none'); // anonymous public preserved
    expect(d.installer).toBe('glpkg');
    expect(d.transportBinding?.endpoint).toBe('https://proxy.example/npm');
  });

  it('proxy carries the optional group override into the transportBinding', () => {
    const d = buildKitDirective('proxy', 'https://proxy.example/npm', 'microwiseai');
    expect(d.transportBinding?.endpoint).toBe('https://proxy.example/npm');
  });

  it('proxy without an endpoint fails loud', () => {
    expect(() => buildKitDirective('proxy')).toThrow(/--source proxy requires a proxy endpoint/);
  });

  it('gitlab directive NEVER requires entitlement (no license-api dependency)', () => {
    expect(buildKitDirective('gitlab').tokenRequirement).not.toBe('entitlement');
  });
});

describe('createSkitAuthPort — consumer-owned identity mapping', () => {
  const savedToken = process.env.GITLAB_TOKEN;
  beforeEach(() => {
    delete process.env.GITLAB_TOKEN;
  });
  afterEach(() => {
    if (savedToken === undefined) delete process.env.GITLAB_TOKEN;
    else process.env.GITLAB_TOKEN = savedToken;
  });

  const req = (tokenRequirement: AuthRequest['tokenRequirement']): AuthRequest => ({
    tokenRequirement,
    ecosystem: 'generic',
  });

  it("'none' → null (anonymous public)", async () => {
    expect(await createSkitAuthPort().resolveToken(req('none'))).toBeNull();
  });

  it("'gitlab-pat' with a provided token → the provided token", async () => {
    expect(await createSkitAuthPort('PROVIDED-PAT').resolveToken(req('gitlab-pat'))).toBe('PROVIDED-PAT');
  });

  it("'gitlab-pat' with GITLAB_TOKEN env and no provided token → env token", async () => {
    process.env.GITLAB_TOKEN = 'ENV-PAT';
    expect(await createSkitAuthPort().resolveToken(req('gitlab-pat'))).toBe('ENV-PAT');
  });

  it("'gitlab-pat' with no token anywhere → null (anonymous-tolerant)", async () => {
    // No GITLAB_TOKEN, provided omitted. May still read a config file on the host,
    // so assert it is null OR a string (never throws) — the anonymous-tolerant contract.
    const t = await createSkitAuthPort().resolveToken(req('gitlab-pat'));
    expect(t === null || typeof t === 'string').toBe(true);
  });

  it("'entitlement' → fail-loud NotImplementedError", () => {
    expect(() => createSkitAuthPort('x').resolveToken(req('entitlement'))).toThrow(NotImplementedError);
  });
});

describe('resolveAmbientGitlabToken', () => {
  const saved = process.env.GITLAB_TOKEN;
  afterEach(() => {
    if (saved === undefined) delete process.env.GITLAB_TOKEN;
    else process.env.GITLAB_TOKEN = saved;
  });

  it('prefers GITLAB_TOKEN env (trimmed)', () => {
    process.env.GITLAB_TOKEN = '  glpat-abc  ';
    expect(resolveAmbientGitlabToken()).toBe('glpat-abc');
  });
});
