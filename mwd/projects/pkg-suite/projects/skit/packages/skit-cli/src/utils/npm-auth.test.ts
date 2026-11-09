import { describe, it, expect } from 'vitest';
import { readFileSync, statSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildInheritedNpmAuth,
  resolveInheritedNpmAuth,
  resolveUserNpmrcPath,
  parseNpmHttpFailure,
  formatNpmInstallError,
  formatHttpFailure,
  redactUrl,
  redactSecrets,
} from './npm-auth.js';
import { writeScopedNpmrc } from './temp-npmrc.js';

const PROXY = 'https://proxy.example.dev';
const SECRET = 'npm_PLAINTEXT_SECRET_1234567890';

describe('buildInheritedNpmAuth', () => {
  it('copies an env-reference auth line verbatim when the var is set', () => {
    const npmrc = `@ist:registry=${PROXY}/\n//proxy.example.dev/:_authToken=\${IST_SESSION_TOKEN}\n`;
    const auth = buildInheritedNpmAuth(PROXY, npmrc, { IST_SESSION_TOKEN: 'x-session' });
    expect(auth.lines).toEqual(['//proxy.example.dev/:_authToken=${IST_SESSION_TOKEN}']);
    expect(auth.env).toEqual({});
  });

  it('skips an env-reference line whose var is unset (npm would abort) → anonymous', () => {
    const npmrc = `//proxy.example.dev/:_authToken=\${IST_SESSION_TOKEN}\n`;
    const auth = buildInheritedNpmAuth(PROXY, npmrc, {});
    expect(auth.lines).toEqual([]);
    expect(auth.env).toEqual({});
  });

  it('moves a PLAINTEXT token into child env and writes only a ${VAR} reference', () => {
    const npmrc = `//proxy.example.dev/:_authToken=${SECRET}\n`;
    const auth = buildInheritedNpmAuth(PROXY, npmrc, {});
    expect(auth.lines).toEqual(['//proxy.example.dev/:_authToken=${SKIT_NPM_AUTH_0}']);
    expect(auth.env).toEqual({ SKIT_NPM_AUTH_0: SECRET });
    expect(auth.lines.join('\n')).not.toContain(SECRET);
  });

  it('ignores auth lines for other registries', () => {
    const npmrc = `//registry.npmjs.org/:_authToken=${SECRET}\n//other.dev/:_authToken=\${X}\n`;
    const auth = buildInheritedNpmAuth(PROXY, npmrc, { X: '1' });
    expect(auth.lines).toEqual([]);
    expect(auth.env).toEqual({});
  });

  it('matches regardless of trailing slash on the registry URL', () => {
    const npmrc = `//proxy.example.dev/:_authToken=\${T}\n`;
    expect(buildInheritedNpmAuth(`${PROXY}/`, npmrc, { T: '1' }).lines).toHaveLength(1);
    expect(buildInheritedNpmAuth(PROXY, npmrc, { T: '1' }).lines).toHaveLength(1);
  });

  it('falls back to an IST_SESSION_TOKEN reference when the npmrc has no proxy auth', () => {
    const auth = buildInheritedNpmAuth(PROXY, null, { IST_SESSION_TOKEN: 'sess-value' });
    expect(auth.lines).toEqual(['//proxy.example.dev/:_authToken=${IST_SESSION_TOKEN}']);
    expect(auth.lines.join('\n')).not.toContain('sess-value');
  });

  it('no npmrc auth and no session token → no lines (anonymous, unchanged)', () => {
    expect(buildInheritedNpmAuth(PROXY, '@ist:registry=https://x/\n', {})).toEqual({
      lines: [],
      env: {},
    });
  });
});

describe('resolveUserNpmrcPath / resolveInheritedNpmAuth', () => {
  it('honors the ORIGINAL NPM_CONFIG_USERCONFIG, else $HOME/.npmrc', () => {
    expect(resolveUserNpmrcPath({ NPM_CONFIG_USERCONFIG: '/a/b' })).toBe('/a/b');
    expect(resolveUserNpmrcPath({ HOME: '/h' })).toBe(join('/h', '.npmrc'));
  });

  it('reads the user npmrc from disk; a missing file contributes nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'skit-npmauth-'));
    try {
      const p = join(dir, 'rc');
      writeFileSync(p, `//proxy.example.dev/:_authToken=${SECRET}\n`);
      const auth = resolveInheritedNpmAuth(PROXY, { NPM_CONFIG_USERCONFIG: p });
      expect(auth.env.SKIT_NPM_AUTH_0).toBe(SECRET);
      expect(resolveInheritedNpmAuth(PROXY, { NPM_CONFIG_USERCONFIG: join(dir, 'nope') })).toEqual({
        lines: [],
        env: {},
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('writeScopedNpmrc with inherited auth (file content + mode)', () => {
  it('writes env-reference auth lines only — no plaintext token on disk, mode 0600', () => {
    const auth = buildInheritedNpmAuth(PROXY, `//proxy.example.dev/:_authToken=${SECRET}\n`, {});
    const rc = writeScopedNpmrc(['@ist'], `${PROXY}/`, {}, auth.lines);
    try {
      const body = readFileSync(rc.path, 'utf-8');
      expect(body).toContain('@ist:registry=https://proxy.example.dev/');
      expect(body).toContain('//proxy.example.dev/:_authToken=${SKIT_NPM_AUTH_0}');
      expect(body).not.toContain(SECRET);
      if (process.platform !== 'win32') {
        expect(statSync(rc.path).mode & 0o777).toBe(0o600);
      }
    } finally {
      rc.cleanup();
    }
  });

  it('without auth lines the body is exactly the anonymous scoped npmrc', () => {
    const rc = writeScopedNpmrc(['@ist'], `${PROXY}/`);
    try {
      expect(readFileSync(rc.path, 'utf-8')).toBe('@ist:registry=https://proxy.example.dev/\n');
    } finally {
      rc.cleanup();
    }
  });
});

describe('npm HTTP failure reporting', () => {
  const NPM_401 =
    'Command failed: npm install -g @microwiseai/ssot-checker\n' +
    'npm error code E401\n' +
    'npm error 401 Unauthorized - GET https://proxy.example.dev/@microwiseai%2fssot-checker - Authentication required';

  it('parses status, method and URL from npm output', () => {
    expect(parseNpmHttpFailure(NPM_401)).toEqual({
      status: 401,
      method: 'GET',
      url: 'https://proxy.example.dev/@microwiseai%2fssot-checker',
    });
    expect(parseNpmHttpFailure('npm error code E403\n')).toEqual({ status: 403 });
    expect(parseNpmHttpFailure('npm error code ENOTFOUND')).toBeNull();
  });

  it('401 → message carries the code + URL + auth hint, and is not "not found"', () => {
    const msg = formatNpmInstallError(['@microwiseai/ssot-checker'], NPM_401);
    expect(msg).toContain('HTTP 401');
    expect(msg).toContain('GET https://proxy.example.dev/@microwiseai%2fssot-checker');
    expect(msg).toMatch(/authentication required/i);
    expect(msg).not.toMatch(/skit\.json not found/i);
  });

  it('403 → entitlement hint', () => {
    const msg = formatNpmInstallError(
      ['@x/y'],
      'npm error 403 Forbidden - GET https://proxy.example.dev/@x%2fy - Not entitled'
    );
    expect(msg).toContain('HTTP 403');
    expect(msg).toMatch(/not entitled/i);
  });

  it('never leaks token material from npm output or known secrets', () => {
    const raw = `${NPM_401}\n//proxy.example.dev/:_authToken=${SECRET}\nAuthorization: Bearer ${SECRET}`;
    const msg = formatNpmInstallError(['@x/y'], raw, [SECRET]);
    expect(msg).not.toContain(SECRET);
    expect(redactSecrets('token glpat-abcDEF123 here')).not.toContain('glpat-abcDEF123');
  });

  it('non-HTTP failures keep the original message', () => {
    expect(formatNpmInstallError(['a'], 'boom')).toBe('Failed to install npm dependencies [a]: boom');
  });

  it('formatHttpFailure / redactUrl strip credentials from URLs', () => {
    expect(redactUrl('https://u:p@h.dev/x?token=abc')).toBe('https://h.dev/x');
    expect(formatHttpFailure(401, 'https://h.dev/x?t=1', { method: 'GET' })).toMatch(
      /^HTTP 401 — GET https:\/\/h\.dev\/x \(authentication required/
    );
  });
});
