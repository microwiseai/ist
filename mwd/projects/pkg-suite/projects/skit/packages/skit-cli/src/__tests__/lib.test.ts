import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetSkitConfigCache } from '../utils/skit-config.js';
import {
  getSessionId,
  getScopesFromEnv,
  getRegistryUrl,
  REGISTRY_PROXY_URL,
  getGitlabHost,
  getGitlabGroup,
  DEFAULT_GITLAB_HOST,
  resolveScopeGroup,
  deriveProxyRoutingScopes,
  findDeclaredGroup,
  buildGenericDownloadCommand,
  buildGlobalInstallCommand,
  normalizeNpmDependency,
  buildNpmInstallCommand,
  scopeOf,
  isValidPolicyName,
  POLICY_NAME_PATTERN,
  readManifestPolicy,
  fetchVersionMetadata,
  resolveRequestedVersion,
  NPMJS_REGISTRY,
  NPMJS_NATIVE_SCOPES,
  getNpmjsScopesFromEnv,
  getNpmjsNativeScopes,
  isNpmjsNativeScope,
  sameRegistryUrl,
  parseGlpkgProxyStatus,
  planGlpkgBootstrap,
  ensureGlpkgBootstrap,
  resetGlpkgBootstrapMemo,
  type GlpkgBootstrapIO,
} from '../lib.js';

describe('getSessionId', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('should return SKIT_SESSION_ID when set', () => {
    process.env.SKIT_SESSION_ID = 'test-session-123';
    expect(getSessionId()).toBe('test-session-123');
  });

  it('should return undefined when SKIT_SESSION_ID is not set', () => {
    delete process.env.SKIT_SESSION_ID;
    expect(getSessionId()).toBeUndefined();
  });

  it('should return empty string when SKIT_SESSION_ID is empty', () => {
    process.env.SKIT_SESSION_ID = '';
    expect(getSessionId()).toBe('');
  });
});

// REVIVED (C2): getScopesFromEnv is now the env-override layer of the §4B.6
// group-resolution chain (SKIT_REGISTRY_MAPPING CSV → extra known scopes, routed
// to the bundled default group). Un-skipped; the parsing contract below is honored
// verbatim by the lib.ts implementation.
describe('getScopesFromEnv', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('should return empty array when SKIT_REGISTRY_MAPPING is not set', () => {
    delete process.env.SKIT_REGISTRY_MAPPING;
    expect(getScopesFromEnv()).toEqual([]);
  });

  it('should parse single scope', () => {
    process.env.SKIT_REGISTRY_MAPPING = '@ist';
    expect(getScopesFromEnv()).toEqual(['@ist']);
  });

  it('should parse multiple scopes', () => {
    process.env.SKIT_REGISTRY_MAPPING = '@ist,@mwd-deps,@custom';
    expect(getScopesFromEnv()).toEqual(['@ist', '@mwd-deps', '@custom']);
  });

  it('should trim whitespace from scopes', () => {
    process.env.SKIT_REGISTRY_MAPPING = '@ist , @mwd-deps , @custom';
    expect(getScopesFromEnv()).toEqual(['@ist', '@mwd-deps', '@custom']);
  });

  it('should filter empty strings', () => {
    process.env.SKIT_REGISTRY_MAPPING = '@ist,,@custom,';
    expect(getScopesFromEnv()).toEqual(['@ist', '@custom']);
  });

  it('should return empty array for empty string', () => {
    process.env.SKIT_REGISTRY_MAPPING = '';
    expect(getScopesFromEnv()).toEqual([]);
  });
});

// P1 registry-generalization chain: ① IST_REGISTRY_URL → ② SKIT_REGISTRY →
// ③ ~/.config/skit/config.json registryUrl → ④ built-in REGISTRY_PROXY_URL.
// Hermetic: XDG_CONFIG_HOME points at a fresh empty temp dir each test and the
// config cache is reset, so the real user config never leaks in.
describe('getRegistryUrl (P1 resolution chain)', () => {
  const originalEnv = process.env;
  let cfgRoot: string;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    cfgRoot = mkdtempSync(join(tmpdir(), 'skit-cfgtest-'));
    process.env.XDG_CONFIG_HOME = cfgRoot; // empty → no config file by default
    delete process.env.IST_REGISTRY_URL;
    delete process.env.SKIT_REGISTRY;
    resetSkitConfigCache();
  });

  afterEach(() => {
    process.env = originalEnv;
    resetSkitConfigCache();
    rmSync(cfgRoot, { recursive: true, force: true });
  });

  /** Write ~/.config/skit/config.json under the temp XDG root. */
  function writeConfig(obj: unknown): void {
    const dir = join(cfgRoot, 'skit');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), typeof obj === 'string' ? obj : JSON.stringify(obj));
    resetSkitConfigCache();
  }

  it('(a) no env + no config → built-in REGISTRY_PROXY_URL (backward-compat)', () => {
    expect(getRegistryUrl()).toBe(REGISTRY_PROXY_URL);
  });

  it('(b) config only → config.registryUrl', () => {
    writeConfig({ registryUrl: 'https://proxy.acme.dev' });
    expect(getRegistryUrl()).toBe('https://proxy.acme.dev');
  });

  it('(c) precedence: IST_REGISTRY_URL > SKIT_REGISTRY > config', () => {
    writeConfig({ registryUrl: 'https://cfg.example' });
    process.env.SKIT_REGISTRY = 'https://skit.example';
    process.env.IST_REGISTRY_URL = 'https://ist.example';
    expect(getRegistryUrl()).toBe('https://ist.example');

    delete process.env.IST_REGISTRY_URL;
    resetSkitConfigCache();
    expect(getRegistryUrl()).toBe('https://skit.example'); // SKIT beats config

    delete process.env.SKIT_REGISTRY;
    resetSkitConfigCache();
    expect(getRegistryUrl()).toBe('https://cfg.example'); // config beats built-in
  });

  it('legacy SKIT_REGISTRY still honored (alias preserved)', () => {
    process.env.SKIT_REGISTRY = 'https://custom-registry.example.com';
    expect(getRegistryUrl()).toBe('https://custom-registry.example.com');
  });

  it('empty env values are skipped (fall through)', () => {
    process.env.IST_REGISTRY_URL = '';
    process.env.SKIT_REGISTRY = '';
    expect(getRegistryUrl()).toBe(REGISTRY_PROXY_URL);
  });

  it('(d) invalid scheme → fail-soft: warn + fall through to next layer', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.IST_REGISTRY_URL = 'not-a-url'; // invalid → skipped
    process.env.SKIT_REGISTRY = 'https://valid.example';
    expect(getRegistryUrl()).toBe('https://valid.example');
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/not a valid http\(s\) URL/));
    warn.mockRestore();
  });

  it('(d2) invalid config URL → fail-soft to built-in', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeConfig({ registryUrl: 'ftp://nope' });
    expect(getRegistryUrl()).toBe(REGISTRY_PROXY_URL);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('(d3) malformed config JSON → fail-soft (warn) + built-in', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeConfig('{ this is not json');
    expect(getRegistryUrl()).toBe(REGISTRY_PROXY_URL);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/not valid JSON/));
    warn.mockRestore();
  });
});

// P2 T1 — gitlab host / group resolution chains (skit-side; INERT on the kit
// download path until T2/glpkg, but the resolvers themselves are real + tested).
describe('getGitlabHost / getGitlabGroup (P2 T1 chains)', () => {
  const originalEnv = process.env;
  let cfgRoot: string;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    cfgRoot = mkdtempSync(join(tmpdir(), 'skit-p2test-'));
    process.env.XDG_CONFIG_HOME = cfgRoot;
    delete process.env.IST_GITLAB_HOST;
    delete process.env.IST_GITLAB_GROUP;
    resetSkitConfigCache();
  });

  afterEach(() => {
    process.env = originalEnv;
    resetSkitConfigCache();
    rmSync(cfgRoot, { recursive: true, force: true });
  });

  function writeConfig(obj: unknown): void {
    const dir = join(cfgRoot, 'skit');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), typeof obj === 'string' ? obj : JSON.stringify(obj));
    resetSkitConfigCache();
  }

  describe('getGitlabHost', () => {
    it('no env + no config → built-in gitlab.com (backward-compat)', () => {
      expect(getGitlabHost()).toBe(DEFAULT_GITLAB_HOST);
      expect(getGitlabHost()).toBe('gitlab.com');
    });

    it('precedence: IST_GITLAB_HOST > config gitlabHost > gitlab.com', () => {
      writeConfig({ gitlabHost: 'gitlab.cfg.com' });
      process.env.IST_GITLAB_HOST = 'gitlab.env.com';
      expect(getGitlabHost()).toBe('gitlab.env.com');

      delete process.env.IST_GITLAB_HOST;
      resetSkitConfigCache();
      expect(getGitlabHost()).toBe('gitlab.cfg.com');
    });

    it('strips a scheme + warns (glpkg wants a bare host)', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      process.env.IST_GITLAB_HOST = 'https://gitlab.acme.com/';
      expect(getGitlabHost()).toBe('gitlab.acme.com');
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/included a scheme/));
      warn.mockRestore();
    });

    it('skips a blank env value (falls through)', () => {
      process.env.IST_GITLAB_HOST = '   ';
      writeConfig({ gitlabHost: 'gitlab.cfg.com' });
      expect(getGitlabHost()).toBe('gitlab.cfg.com');
    });
  });

  describe('getGitlabGroup', () => {
    it('no manifest + no env + no config → undefined (glpkg bundled-map fallback)', () => {
      expect(getGitlabGroup(undefined, '@acme')).toBeUndefined();
    });

    it('precedence: manifest registry[scope].group > IST_GITLAB_GROUP > config', () => {
      writeConfig({ gitlabGroup: 'cfg-group' });
      process.env.IST_GITLAB_GROUP = 'env-group';
      const registry = { '@acme': { group: 'manifest-group' } };
      expect(getGitlabGroup(registry, '@acme')).toBe('manifest-group');

      // no manifest entry for this scope → env wins
      expect(getGitlabGroup(registry, '@other')).toBe('env-group');

      delete process.env.IST_GITLAB_GROUP;
      resetSkitConfigCache();
      expect(getGitlabGroup(undefined, '@acme')).toBe('cfg-group');
    });

    it('manifest layer needs both registry AND scope', () => {
      const registry = { '@acme': { group: 'manifest-group' } };
      process.env.IST_GITLAB_GROUP = 'env-group';
      expect(getGitlabGroup(registry)).toBe('env-group'); // no scope → skip author layer
      expect(getGitlabGroup(undefined, '@acme')).toBe('env-group'); // no registry → skip
    });
  });
});

// ─────────────────────────────────────────────────────────────
// C2: group / source install
// ─────────────────────────────────────────────────────────────

describe('resolveScopeGroup (manifest registry chain — owner hardcode removed, [B])', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    delete process.env.SKIT_REGISTRY_MAPPING;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('resolves group from the manifest registry entry (best-effort id 0)', () => {
    const registry = { '@ist': { group: 'microwiseai' } };
    expect(resolveScopeGroup('@ist', registry)).toEqual({ name: 'microwiseai', id: 0 });
  });

  it('resolves an arbitrary author scope/group from the registry (generalization)', () => {
    const registry = { '@acme': { group: 'acme-org', url: 'https://proxy.acme.dev/' } };
    expect(resolveScopeGroup('@acme', registry)).toEqual({ name: 'acme-org', id: 0 });
  });

  it('returns undefined when no registry is supplied (owner group-id hardcode removed)', () => {
    // Regression guard for [B]: the bundled microwiseai/110834981 fallback is GONE.
    expect(resolveScopeGroup('@ist')).toBeUndefined();
    expect(resolveScopeGroup('@microwiseai')).toBeUndefined();
  });

  it('returns undefined for a scope absent from the registry', () => {
    expect(resolveScopeGroup('@unknown', { '@ist': { group: 'microwiseai' } })).toBeUndefined();
  });
});

describe('deriveProxyRoutingScopes (anonymous .npmrc sibling-scope pre-registration, [B])', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    delete process.env.SKIT_REGISTRY_MAPPING;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  // ★ NO-TOKENLESS-REGRESSION GUARD: the legacy scopes MUST still be pre-registered
  // even when the installing manifest declares nothing, so an un-migrated kit's
  // transitive private-scope deps keep resolving via the proxy (not 404 on npmjs).
  it('keeps the legacy routing safety net when nothing else is supplied', () => {
    const scopes = deriveProxyRoutingScopes({});
    for (const legacy of ['@ist', '@mwd-tools', '@mwd-deps', '@glpkg', '@microwiseai']) {
      expect(scopes).toContain(legacy);
    }
  });

  it('unions manifest registry scopes ∪ legacy net ∪ dep scopes (deduped)', () => {
    const scopes = deriveProxyRoutingScopes({
      registryScopes: ['@acme', '@ist'], // @ist overlaps the legacy net
      proxySpecs: ['@beta/widget@1.0.0', '@ist/pkg@2.0.0'],
    });
    // author-declared scope present (generalization)…
    expect(scopes).toContain('@acme');
    // …dep's own scope present…
    expect(scopes).toContain('@beta');
    // …legacy net still present…
    expect(scopes).toContain('@microwiseai');
    // …and no duplicate @ist despite three sources requesting it.
    expect(scopes.filter((s) => s === '@ist')).toHaveLength(1);
  });

  it('honors the env routing override (SKIT_REGISTRY_MAPPING)', () => {
    process.env.SKIT_REGISTRY_MAPPING = '@envscope';
    expect(deriveProxyRoutingScopes({})).toContain('@envscope');
  });

  it('ignores unscoped dep specs (no bare-name scope)', () => {
    const scopes = deriveProxyRoutingScopes({ proxySpecs: ['lodash@4.0.0'] });
    expect(scopes).not.toContain(undefined);
    expect(scopes.every((s) => s.startsWith('@'))).toBe(true);
  });
});

describe('findDeclaredGroup (skit.json glpkg.groups, §4C)', () => {
  const groups = {
    microwiseai: ['@ist/foo', '@ist/bar'],
    otherorg: ['@other/x'],
  };

  it('finds the group that lists the package', () => {
    expect(findDeclaredGroup(groups, '@ist/bar')).toBe('microwiseai');
    expect(findDeclaredGroup(groups, '@other/x')).toBe('otherorg');
  });

  it('returns undefined when the package is not mapped', () => {
    expect(findDeclaredGroup(groups, '@ist/missing')).toBeUndefined();
  });

  it('returns undefined for an undefined mapping', () => {
    expect(findDeclaredGroup(undefined, '@ist/foo')).toBeUndefined();
  });
});

describe('buildGenericDownloadCommand (kit tarball; no hardcoded group)', () => {
  it('omits --group and --source by default (delegates to glpkg discovery)', () => {
    const cmd = buildGenericDownloadCommand({ pkgSpec: '@ist/relay-kit', stagingDir: '/tmp/s' });
    expect(cmd).toBe('glpkg install @ist/relay-kit --generic -o "/tmp/s"');
    // ★ regression guard: the removed hardcode must never come back
    expect(cmd).not.toContain('--group microwiseai');
  });

  it('adds --group only when an explicit override is given', () => {
    const cmd = buildGenericDownloadCommand({
      pkgSpec: '@ist/relay-kit@1.2.3',
      stagingDir: '/tmp/s',
      group: 'otherorg',
    });
    expect(cmd).toBe('glpkg install @ist/relay-kit@1.2.3 --generic --group otherorg -o "/tmp/s"');
  });

  it('reflects --source when provided', () => {
    const cmd = buildGenericDownloadCommand({
      pkgSpec: '@ist/relay-kit',
      stagingDir: '/tmp/s',
      source: 'proxy',
    });
    expect(cmd).toBe('glpkg install @ist/relay-kit --generic --source proxy -o "/tmp/s"');
  });
});

describe('buildGlobalInstallCommand (dep/CLI; -g stays --global)', () => {
  it('defaults to --source proxy (0.1.32 default restored; anonymous-safe) and keeps -g (global)', () => {
    const cmd = buildGlobalInstallCommand('@glpkg/cli@0.2.1');
    expect(cmd).toBe('glpkg install -g @glpkg/cli@0.2.1 --source proxy');
    // ★ -g must remain --global, never repurposed as --group
    expect(cmd).toContain('-g @glpkg/cli@0.2.1');
  });

  it('honors an explicit proxy source', () => {
    expect(buildGlobalInstallCommand('@ist/pkg-finder', 'proxy')).toBe(
      'glpkg install -g @ist/pkg-finder --source proxy'
    );
  });
});

// ─────────────────────────────────────────────────────────────
// G2: skit.json policy field (named condition catalog, license G1)
// ─────────────────────────────────────────────────────────────

describe('isValidPolicyName (license G1 name format)', () => {
  it('exposes the exact license G1 pattern', () => {
    expect(POLICY_NAME_PATTERN.source).toBe('^[a-z0-9]+(?:[-/][a-z0-9]+)*$');
  });

  it('accepts valid policy names', () => {
    for (const name of ['public', 'ist-login', 'licensed', 'tier/pro', 'a', 'a1', 'x-y-z', 'org/team/pkg']) {
      expect(isValidPolicyName(name)).toBe(true);
    }
  });

  it('rejects invalid policy names', () => {
    for (const name of [
      '',            // empty
      'Public',      // uppercase
      'ist_login',   // underscore not allowed
      '-lead',       // leading separator
      'trail-',      // trailing separator
      'a--b',        // double separator
      'a//b',        // double separator
      'a b',         // space
      '@scope/pkg',  // '@' not allowed
    ]) {
      expect(isValidPolicyName(name)).toBe(false);
    }
  });
});

describe('readManifestPolicy (glpkg.policy convention f7a5c3f)', () => {
  it('reads the nested glpkg.policy field', () => {
    expect(readManifestPolicy({ glpkg: { policy: 'ist-login' } })).toBe('ist-login');
  });

  it('returns undefined when no policy is declared', () => {
    expect(readManifestPolicy({ glpkg: { groups: {} } })).toBeUndefined();
    expect(readManifestPolicy({})).toBeUndefined();
    expect(readManifestPolicy(undefined)).toBeUndefined();
    expect(readManifestPolicy(null)).toBeUndefined();
  });

  it('does NOT read a legacy top-level policy field (must live under glpkg)', () => {
    // Guards the relocation: top-level `policy` is intentionally ignored.
    expect(readManifestPolicy({ policy: 'public' } as { glpkg?: { policy?: string } })).toBeUndefined();
  });

  it('throws (fail-fast) on a malformed policy name', () => {
    expect(() => readManifestPolicy({ glpkg: { policy: 'Bad_Name' } })).toThrow(/Invalid glpkg\.policy/);
  });
});

// ─────────────────────────────────────────────────────────────
// F1: proxy anonymous version-enumeration endpoint
// ─────────────────────────────────────────────────────────────

describe('fetchVersionMetadata / resolveRequestedVersion (F1 endpoint)', () => {
  const originalFetch = global.fetch;
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.SKIT_REGISTRY; // use the default proxy base
  });
  afterEach(() => {
    global.fetch = originalFetch;
    process.env = originalEnv;
  });

  function mockFetch(payload: unknown, status = 200): string[] {
    const urls: string[] = [];
    global.fetch = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    return urls;
  }

  it('builds the generic versions URL on the proxy base (no range)', async () => {
    const urls = mockFetch({ name: '@ist/foo', versions: ['1.0.0'], latest: '1.0.0' });
    await fetchVersionMetadata('@ist/foo');
    expect(urls[0]).toBe(`${REGISTRY_PROXY_URL}/generic/ist__foo/versions`);
  });

  it('passes ?range= when a range is supplied (encoded)', async () => {
    const urls = mockFetch({
      name: '@ist/foo',
      versions: ['1.2.0', '1.0.0'],
      latest: '1.2.0',
      range: '^1.0.0',
      rangeSupported: true,
      resolved: '1.2.0',
    });
    await fetchVersionMetadata('@ist/foo', '^1.0.0');
    expect(urls[0]).toBe(`${REGISTRY_PROXY_URL}/generic/ist__foo/versions?range=%5E1.0.0`);
  });

  // ★ Task-5 / ADR 0003 — ecosystem-neutral identity. Version resolution keys on
  // the NAME, not on an npm scope. An unscoped / pypi name must FLOW through the
  // same endpoint as a scoped npm name (npm:pypi symmetry) — no "has no scope"
  // privilege. Only an empty/blank name fails loud.
  it('resolves an unscoped/pypi name via the neutral endpoint (no scope precondition)', async () => {
    const urls = mockFetch({ name: 'requests', versions: ['2.31.0'], latest: '2.31.0' });
    const meta = await fetchVersionMetadata('requests');
    expect(meta.latest).toBe('2.31.0');
    // bare name → toRegistryFormat is identity → generic path uses the name as-is.
    expect(urls[0]).toBe(`${REGISTRY_PROXY_URL}/generic/requests/versions`);
  });

  it('fails loud on an empty package name (never on "no scope")', async () => {
    const urls = mockFetch({});
    await expect(fetchVersionMetadata('   ')).rejects.toThrow(/package name is empty/);
    expect(urls).toHaveLength(0);
  });

  it('rejects on 404', async () => {
    mockFetch({ error: 'nope' }, 404);
    await expect(fetchVersionMetadata('@ist/missing')).rejects.toThrow(/No versions found/);
  });

  it('resolveRequestedVersion returns exact versions without any fetch', async () => {
    const urls = mockFetch({});
    await expect(resolveRequestedVersion('@ist/foo', '1.2.3')).resolves.toBe('1.2.3');
    expect(urls).toHaveLength(0);
  });

  it('resolveRequestedVersion resolves latest', async () => {
    mockFetch({ name: '@ist/foo', versions: ['2.0.0', '1.0.0'], latest: '2.0.0' });
    await expect(resolveRequestedVersion('@ist/foo', 'latest')).resolves.toBe('2.0.0');
  });

  it('resolveRequestedVersion uses server-side resolved when rangeSupported', async () => {
    mockFetch({
      name: '@ist/foo',
      versions: ['1.2.0', '1.1.0', '1.0.0'],
      latest: '1.2.0',
      range: '^1.0.0',
      rangeSupported: true,
      resolved: '1.2.0',
    });
    await expect(resolveRequestedVersion('@ist/foo', '^1.0.0')).resolves.toBe('1.2.0');
  });

  it('resolveRequestedVersion falls back to client-side semver when rangeSupported is false', async () => {
    mockFetch({
      name: '@ist/foo',
      versions: ['1.5.0', '1.2.0', '2.0.0'],
      latest: '2.0.0',
      range: '1.x',
      rangeSupported: false,
      resolved: null,
    });
    // '1.x' resolved client-side against the versions list → 1.5.0
    await expect(resolveRequestedVersion('@ist/foo', '1.x')).resolves.toBe('1.5.0');
  });
});

describe('npm dependency source (per-dep, plain-npm)', () => {
  describe('normalizeNpmDependency', () => {
    it('treats a bare string as version with default source gitlab', () => {
      expect(normalizeNpmDependency('1.2.3')).toEqual({ version: '1.2.3', source: 'gitlab' });
    });

    it('preserves an explicit object source (npm)', () => {
      expect(normalizeNpmDependency({ version: '0.8.1', source: 'npm' })).toEqual({
        version: '0.8.1',
        source: 'npm',
      });
    });

    it('preserves an explicit object source (proxy — token-bypass path)', () => {
      expect(normalizeNpmDependency({ version: '0.8.1', source: 'proxy' })).toEqual({
        version: '0.8.1',
        source: 'proxy',
      });
    });

    it('defaults object source to gitlab when omitted', () => {
      expect(normalizeNpmDependency({ version: '0.5.0' })).toEqual({
        version: '0.5.0',
        source: 'gitlab',
      });
    });
  });

  describe('buildNpmInstallCommand', () => {
    it('builds a global npm install for a single spec', () => {
      expect(buildNpmInstallCommand(['@glpkg/cli@0.8.1'])).toBe('npm install -g @glpkg/cli@0.8.1');
    });

    it('joins multiple specs', () => {
      expect(buildNpmInstallCommand(['a@1.0.0', 'b@2.0.0'])).toBe('npm install -g a@1.0.0 b@2.0.0');
    });

    it('uses plain npm (no glpkg binary)', () => {
      expect(buildNpmInstallCommand(['x@1.0.0'])).not.toContain('glpkg');
    });
  });

  describe('scopeOf', () => {
    it('extracts the scope from a scoped name', () => {
      expect(scopeOf('@microwiseai/mwd-lint')).toBe('@microwiseai');
      expect(scopeOf('@ist/tda-kit')).toBe('@ist');
    });

    it('returns undefined for an unscoped name', () => {
      expect(scopeOf('lodash')).toBeUndefined();
    });
  });
});

describe('glpkg bootstrap (free-install track A)', () => {
  describe('sameRegistryUrl', () => {
    it('treats trailing slashes as equal', () => {
      expect(sameRegistryUrl('https://p.dev', 'https://p.dev/')).toBe(true);
      expect(sameRegistryUrl('https://p.dev/', 'https://p.dev')).toBe(true);
      expect(sameRegistryUrl('https://p.dev//', 'https://p.dev')).toBe(true);
    });

    it('ignores surrounding whitespace', () => {
      expect(sameRegistryUrl('  https://p.dev/ ', 'https://p.dev')).toBe(true);
    });

    it('distinguishes genuinely different URLs', () => {
      expect(sameRegistryUrl('https://a.dev', 'https://b.dev')).toBe(false);
    });
  });

  describe('parseGlpkgProxyStatus', () => {
    it('parses the human-readable status block', () => {
      const out = [
        'Proxy Configuration:',
        '  URL:     https://registry-proxy.sisung-kim1.workers.dev/',
        '  Enabled: no',
      ].join('\n');
      expect(parseGlpkgProxyStatus(out)).toEqual({
        url: 'https://registry-proxy.sisung-kim1.workers.dev/',
        enabled: false,
      });
    });

    it('reads enabled=yes as true', () => {
      const out = 'URL: https://p.dev\nEnabled: yes';
      expect(parseGlpkgProxyStatus(out)).toEqual({ url: 'https://p.dev', enabled: true });
    });

    it('normalizes unset placeholders to empty url', () => {
      expect(parseGlpkgProxyStatus('URL: (not set)\nEnabled: no').url).toBe('');
      expect(parseGlpkgProxyStatus('URL: none\nEnabled: no').url).toBe('');
    });

    it('defaults to unset/disabled on empty output', () => {
      expect(parseGlpkgProxyStatus('')).toEqual({ url: '', enabled: false });
    });
  });

  describe('planGlpkgBootstrap', () => {
    const URL = 'https://registry-proxy.sisung-kim1.workers.dev';

    it('installs binary + sets + enables on a fully clean box', () => {
      expect(
        planGlpkgBootstrap(URL, { binaryPresent: false, proxyUrl: '', proxyEnabled: false })
      ).toEqual([
        'npm install -g @glpkg/cli',
        `glpkg config proxy:set ${URL}`,
        'glpkg config proxy:enable',
      ]);
    });

    it('is a no-op when fully bootstrapped (idempotent)', () => {
      expect(
        planGlpkgBootstrap(URL, { binaryPresent: true, proxyUrl: URL, proxyEnabled: true })
      ).toEqual([]);
    });

    it('skips proxy:set when the URL already matches (trailing slash)', () => {
      expect(
        planGlpkgBootstrap(URL, {
          binaryPresent: true,
          proxyUrl: `${URL}/`,
          proxyEnabled: false,
        })
      ).toEqual(['glpkg config proxy:enable']);
    });

    it('re-points a mismatched proxy URL', () => {
      expect(
        planGlpkgBootstrap(URL, {
          binaryPresent: true,
          proxyUrl: 'https://old.dev',
          proxyEnabled: true,
        })
      ).toEqual([`glpkg config proxy:set ${URL}`]);
    });

    it('installs only the binary when proxy already configured', () => {
      expect(
        planGlpkgBootstrap(URL, { binaryPresent: false, proxyUrl: URL, proxyEnabled: true })
      ).toEqual(['npm install -g @glpkg/cli']);
    });
  });

  describe('ensureGlpkgBootstrap', () => {
    beforeEach(() => resetGlpkgBootstrapMemo());
    afterEach(() => resetGlpkgBootstrapMemo());

    const makeIO = (
      overrides: Partial<{
        binaryPresent: boolean;
        proxy: { url: string; enabled: boolean };
        run: (c: string) => void;
      }> = {}
    ): { io: GlpkgBootstrapIO; ran: string[] } => {
      const ran: string[] = [];
      const io: GlpkgBootstrapIO = {
        probeBinary: () => overrides.binaryPresent ?? true,
        probeProxy: () => overrides.proxy ?? { url: '', enabled: false },
        run: overrides.run ?? ((c: string) => ran.push(c)),
      };
      return { io, ran };
    };

    it('runs the full plan on a clean box', async () => {
      const URL = 'https://p.dev';
      const { io, ran } = makeIO({ binaryPresent: false, proxy: { url: '', enabled: false } });
      const executed = await ensureGlpkgBootstrap(URL, io);
      expect(executed).toEqual([
        'npm install -g @glpkg/cli',
        'glpkg config proxy:set https://p.dev',
        'glpkg config proxy:enable',
      ]);
      expect(ran).toEqual(executed);
    });

    it('does nothing when already bootstrapped', async () => {
      const URL = 'https://p.dev';
      const { io, ran } = makeIO({ binaryPresent: true, proxy: { url: URL, enabled: true } });
      expect(await ensureGlpkgBootstrap(URL, io)).toEqual([]);
      expect(ran).toEqual([]);
    });

    it('memoizes: a second call in the same process is a no-op', async () => {
      const URL = 'https://p.dev';
      let probes = 0;
      const io: GlpkgBootstrapIO = {
        probeBinary: () => {
          probes++;
          return false;
        },
        probeProxy: () => ({ url: '', enabled: false }),
        run: () => {},
      };
      await ensureGlpkgBootstrap(URL, io);
      const second = await ensureGlpkgBootstrap(URL, io);
      expect(second).toEqual([]);
      // Binary probed only during the first (un-memoized) call.
      expect(probes).toBe(1);
    });

    it('does not write any auth / token (tokenless invariant)', async () => {
      const URL = 'https://p.dev';
      const { io, ran } = makeIO({ binaryPresent: false, proxy: { url: '', enabled: false } });
      await ensureGlpkgBootstrap(URL, io);
      for (const cmd of ran) {
        expect(cmd).not.toMatch(/token|auth|save|_authToken|NPM_TOKEN/i);
      }
    });
  });
});

describe('npmjs-native scope routing (@glpkg → npmjs)', () => {
  it('NPMJS_REGISTRY is the public npmjs registry', () => {
    expect(NPMJS_REGISTRY).toBe('https://registry.npmjs.org/');
  });

  it('classifies @glpkg as npmjs-native, @ist/@microwiseai as not', () => {
    expect(NPMJS_NATIVE_SCOPES.has('@glpkg')).toBe(true);
    expect(isNpmjsNativeScope('@glpkg')).toBe(true);
    expect(isNpmjsNativeScope('@ist')).toBe(false);
    expect(isNpmjsNativeScope('@microwiseai')).toBe(false);
    expect(isNpmjsNativeScope('@mwd-tools')).toBe(false);
    expect(isNpmjsNativeScope(undefined)).toBe(false);
  });

  // Mirrors the installNpmDeps partition: a source:proxy dep under an npmjs-native
  // scope is diverted to the npm (npmjs) batch, so it never enters the atomic
  // proxy install where a single 401 would fail the whole batch.
  it('routes an @glpkg proxy-source dep to the npm batch, others stay on proxy', () => {
    const deps: Record<string, string> = {
      '@glpkg/cli': '0.8.1',
      '@mwd-tools/git-nested': '0.4.6',
      '@ist/pkg-finder': '2.3.0',
    };
    const npmSpecs: string[] = [];
    const proxySpecs: string[] = [];
    for (const [name, version] of Object.entries(deps)) {
      // bare string -> default source 'gitlab'; with no registry[scope].url in
      // this simplified sim, a non-npmjs-native scope falls through to the proxy
      // batch (the no-regression degrade path), matching the assertions below.
      const { source } = normalizeNpmDependency(version);
      const spec = `${name}@${version}`;
      if (source === 'npm' || isNpmjsNativeScope(scopeOf(name))) {
        npmSpecs.push(spec);
      } else {
        proxySpecs.push(spec);
      }
    }
    expect(npmSpecs).toEqual(['@glpkg/cli@0.8.1']);
    expect(proxySpecs).toEqual(['@mwd-tools/git-nested@0.4.6', '@ist/pkg-finder@2.3.0']);
  });
});

// C2: SKIT_NPMJS_SCOPES env extends the npmjs-native set (third-party scopes).
describe('SKIT_NPMJS_SCOPES env extension (C2)', () => {
  const originalEnv = process.env;
  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    delete process.env.SKIT_NPMJS_SCOPES;
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  it('no env → effective set equals the built-in default (backward-compat)', () => {
    expect([...getNpmjsNativeScopes()]).toEqual([...NPMJS_NATIVE_SCOPES]);
    expect(getNpmjsNativeScopes().has('@glpkg')).toBe(true);
    expect(getNpmjsScopesFromEnv()).toEqual([]);
  });

  it('parses CSV + normalizes a leading @', () => {
    process.env.SKIT_NPMJS_SCOPES = '@acme, beta , @acme';
    expect(getNpmjsScopesFromEnv()).toEqual(['@acme', '@beta', '@acme']);
    const eff = getNpmjsNativeScopes();
    expect(eff.has('@glpkg')).toBe(true); // default retained
    expect(eff.has('@acme')).toBe(true);
    expect(eff.has('@beta')).toBe(true);
  });

  it('isNpmjsNativeScope honors the env extension', () => {
    expect(isNpmjsNativeScope('@acme')).toBe(false);
    process.env.SKIT_NPMJS_SCOPES = '@acme';
    expect(isNpmjsNativeScope('@acme')).toBe(true);
    expect(isNpmjsNativeScope('@glpkg')).toBe(true); // default still native
    expect(isNpmjsNativeScope('@ist')).toBe(false); // unrelated scope
  });

  it('empty/blank env → no extension', () => {
    process.env.SKIT_NPMJS_SCOPES = '  ,, ';
    expect(getNpmjsScopesFromEnv()).toEqual([]);
    expect([...getNpmjsNativeScopes()]).toEqual([...NPMJS_NATIVE_SCOPES]);
  });
});
