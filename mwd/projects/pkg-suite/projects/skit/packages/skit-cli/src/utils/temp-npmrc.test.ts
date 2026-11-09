import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import {
  buildScopedNpmrcContent,
  writeScopedNpmrc,
  buildGitlabNpmrcContent,
  writeGitlabScopedNpmrc,
  npmrcAuthKey,
} from './temp-npmrc.js';

describe('buildScopedNpmrcContent', () => {
  it('maps each scope to the registry with no auth line', () => {
    const content = buildScopedNpmrcContent(['@ist', '@microwiseai'], 'https://proxy.example/');
    expect(content).toBe(
      '@ist:registry=https://proxy.example/\n@microwiseai:registry=https://proxy.example/\n'
    );
    expect(content).not.toContain('_authToken');
    expect(content).not.toContain('_auth');
  });

  it('normalizes scopes missing the leading @', () => {
    const content = buildScopedNpmrcContent(['ist'], 'https://proxy/');
    expect(content).toBe('@ist:registry=https://proxy/\n');
  });

  it('de-duplicates scopes', () => {
    const content = buildScopedNpmrcContent(['@ist', 'ist', '@ist'], 'https://proxy/');
    expect(content).toBe('@ist:registry=https://proxy/\n');
  });

  describe('overrides (npmjs-native scope routing)', () => {
    it('pins an override scope to its registry, emitted first', () => {
      const content = buildScopedNpmrcContent(['@ist'], 'https://proxy/', {
        '@glpkg': 'https://registry.npmjs.org/',
      });
      expect(content).toBe(
        '@glpkg:registry=https://registry.npmjs.org/\n@ist:registry=https://proxy/\n'
      );
    });

    it('override wins over the default registry for the same scope', () => {
      const content = buildScopedNpmrcContent(['@glpkg', '@ist'], 'https://proxy/', {
        '@glpkg': 'https://registry.npmjs.org/',
      });
      // @glpkg routed to npmjs (not proxy), @ist stays on proxy, no dup line.
      expect(content).toBe(
        '@glpkg:registry=https://registry.npmjs.org/\n@ist:registry=https://proxy/\n'
      );
      expect(content).not.toContain('@glpkg:registry=https://proxy/');
    });

    it('writes no auth line even with overrides', () => {
      const content = buildScopedNpmrcContent(['@ist'], 'https://proxy/', {
        '@glpkg': 'https://registry.npmjs.org/',
      });
      expect(content).not.toContain('_authToken');
      expect(content).not.toContain('_auth');
    });
  });
});

describe('writeScopedNpmrc', () => {
  it('writes a temp .npmrc and cleans it up', () => {
    const npmrc = writeScopedNpmrc(['@ist'], 'https://proxy/');
    expect(existsSync(npmrc.path)).toBe(true);
    expect(readFileSync(npmrc.path, 'utf-8')).toContain('@ist:registry=https://proxy/');
    npmrc.cleanup();
    expect(existsSync(npmrc.path)).toBe(false);
    // idempotent
    expect(() => npmrc.cleanup()).not.toThrow();
  });
});

describe('npmrcAuthKey', () => {
  it('strips the scheme, keeping //host/path/ for the _authToken key', () => {
    expect(npmrcAuthKey('https://gitlab.com/api/v4/groups/9/-/packages/npm/')).toBe(
      '//gitlab.com/api/v4/groups/9/-/packages/npm/'
    );
    expect(npmrcAuthKey('http://gl.example/api/v4/packages/npm/')).toBe(
      '//gl.example/api/v4/packages/npm/'
    );
  });
});

describe('buildGitlabNpmrcContent (gitlab-direct, anonymous-tolerant)', () => {
  const GL = 'https://gitlab.com/api/v4/groups/9/-/packages/npm/';

  it('null token => registry line only, NO auth line (public stays token-free)', () => {
    const content = buildGitlabNpmrcContent([{ scope: '@ist', registryUrl: GL }], null);
    expect(content).toBe(`@ist:registry=${GL}\n`);
    expect(content).not.toContain('_authToken');
  });

  it('a token => registry line + one _authToken line per distinct registry base', () => {
    const content = buildGitlabNpmrcContent([{ scope: '@ist', registryUrl: GL }], 'glpat-XYZ');
    expect(content).toBe(
      `@ist:registry=${GL}\n//gitlab.com/api/v4/groups/9/-/packages/npm/:_authToken=glpat-XYZ\n`
    );
  });

  it('normalizes a scope missing @ and de-dups scope + auth lines', () => {
    const content = buildGitlabNpmrcContent(
      [
        { scope: 'ist', registryUrl: GL },
        { scope: '@ist', registryUrl: GL },
      ],
      'glpat-XYZ'
    );
    // one registry line, one auth line despite two entries on the same base.
    expect(content.match(/@ist:registry=/g)).toHaveLength(1);
    expect(content.match(/_authToken=glpat-XYZ/g)).toHaveLength(1);
  });

  it('emits a distinct auth line per distinct registry base', () => {
    const GL2 = 'https://gitlab.com/api/v4/groups/42/-/packages/npm/';
    const content = buildGitlabNpmrcContent(
      [
        { scope: '@ist', registryUrl: GL },
        { scope: '@acme', registryUrl: GL2 },
      ],
      'glpat-XYZ'
    );
    expect(content.match(/_authToken=glpat-XYZ/g)).toHaveLength(2);
    expect(content).toContain(`@acme:registry=${GL2}`);
  });
});

describe('writeGitlabScopedNpmrc', () => {
  it('writes an anonymous (token-free) gitlab .npmrc and cleans it up', () => {
    const npmrc = writeGitlabScopedNpmrc(
      [{ scope: '@ist', registryUrl: 'https://gitlab.com/api/v4/groups/9/-/packages/npm/' }],
      null
    );
    expect(existsSync(npmrc.path)).toBe(true);
    const body = readFileSync(npmrc.path, 'utf-8');
    expect(body).toContain('@ist:registry=');
    expect(body).not.toContain('_authToken');
    npmrc.cleanup();
    expect(existsSync(npmrc.path)).toBe(false);
    expect(() => npmrc.cleanup()).not.toThrow();
  });
});
