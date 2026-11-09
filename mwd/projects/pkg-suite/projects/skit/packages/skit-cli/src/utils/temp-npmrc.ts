import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A throwaway .npmrc that routes one or more npm scopes to a given registry
 * (typically the registry-proxy) for an ANONYMOUS read — no auth token is
 * written. Callers point npm at it via `NPM_CONFIG_USERCONFIG` for a single
 * install, then call `cleanup()`.
 *
 * This replicates what glpkg does internally (scope -> registry with no auth
 * line when no token is present) WITHOUT requiring the glpkg binary.
 */
export interface TempNpmrc {
  /** Absolute path to the generated .npmrc file. */
  path: string;
  /** Remove the temp directory. Safe to call more than once. */
  cleanup: () => void;
}

/**
 * Build the .npmrc body mapping each scope to `registryUrl` (no auth line).
 * Scopes are normalized to start with '@' and de-duplicated. Exported for tests.
 *
 * `overrides` pins specific scopes to a different registry (e.g. an npmjs-native
 * scope routed to public npmjs instead of the proxy). Override lines are emitted
 * first and win over the default `registryUrl` for the same scope.
 *
 * @example
 * buildScopedNpmrcContent(['@ist', 'microwiseai'], 'https://proxy/')
 * // => "@ist:registry=https://proxy/\n@microwiseai:registry=https://proxy/\n"
 * @example
 * buildScopedNpmrcContent(['@ist'], 'https://proxy/', { '@glpkg': 'https://registry.npmjs.org/' })
 * // => "@glpkg:registry=https://registry.npmjs.org/\n@ist:registry=https://proxy/\n"
 */
export function buildScopedNpmrcContent(
  scopes: string[],
  registryUrl: string,
  overrides: Record<string, string> = {}
): string {
  const lines: string[] = [];
  const seen = new Set<string>();
  const emit = (scope: string, url: string) => {
    const s = scope.startsWith('@') ? scope : `@${scope}`;
    if (seen.has(s)) return;
    seen.add(s);
    lines.push(`${s}:registry=${url}`);
  };
  // Explicit overrides first so they win over the default registry for a scope.
  for (const [scope, url] of Object.entries(overrides)) emit(scope, url);
  for (const scope of scopes) emit(scope, registryUrl);
  return lines.join('\n') + '\n';
}

/**
 * Write a temporary scoped .npmrc under the OS temp dir and return its path plus
 * a cleanup handle. `overrides` pins specific scopes to a different registry
 * (see buildScopedNpmrcContent). `extraLines` are appended verbatim — callers
 * use it ONLY for env-reference auth lines (`//host/:_authToken=${VAR}`, see
 * utils/npm-auth.ts), so no token value is ever written. With no extra lines
 * the file is anonymous (unchanged behavior). The file is created 0600.
 */
export function writeScopedNpmrc(
  scopes: string[],
  registryUrl: string,
  overrides: Record<string, string> = {},
  extraLines: string[] = []
): TempNpmrc {
  const dir = mkdtempSync(join(tmpdir(), 'skit-npmrc-'));
  const path = join(dir, '.npmrc');
  const body =
    buildScopedNpmrcContent(scopes, registryUrl, overrides) +
    (extraLines.length > 0 ? extraLines.join('\n') + '\n' : '');
  writeFileSync(path, body, { encoding: 'utf-8', mode: 0o600 });
  return {
    path,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors — it's a temp dir.
      }
    },
  };
}

/** One GitLab-direct scope → its group registry base URL. */
export interface GitlabScopeEntry {
  /** npm scope, e.g. '@ist' (normalized to start with '@'). */
  scope: string;
  /** GitLab group npm registry base URL for this scope (from manifest registry). */
  registryUrl: string;
}

/**
 * Convert a registry base URL to its npm auth-key prefix: npm keys `_authToken`
 * lines by the scheme-less `//host/path/` form. e.g.
 *   `https://gitlab.com/api/v4/groups/9/-/packages/npm/`
 *     -> `//gitlab.com/api/v4/groups/9/-/packages/npm/`
 * A trailing slash is preserved (npm matches the registry path exactly).
 */
export function npmrcAuthKey(registryUrl: string): string {
  return registryUrl.replace(/^https?:/i, '');
}

/**
 * Build a GitLab-direct .npmrc body: per-scope `@scope:registry=<url>` lines plus,
 * when `token` is non-null, one `//<host/path>/:_authToken=<token>` line per
 * DISTINCT registry base. When `token` is null the body carries NO auth line —
 * an anonymous read, so a PUBLIC package still installs token-free (the no-token
 * public invariant is preserved for the gitlab origin too). Exported for tests.
 */
export function buildGitlabNpmrcContent(
  entries: GitlabScopeEntry[],
  token: string | null
): string {
  const lines: string[] = [];
  const seenScope = new Set<string>();
  const seenAuth = new Set<string>();
  for (const { scope, registryUrl } of entries) {
    const s = scope.startsWith('@') ? scope : `@${scope}`;
    if (!seenScope.has(s)) {
      seenScope.add(s);
      lines.push(`${s}:registry=${registryUrl}`);
    }
    if (token) {
      const authKey = npmrcAuthKey(registryUrl);
      if (!seenAuth.has(authKey)) {
        seenAuth.add(authKey);
        lines.push(`${authKey}:_authToken=${token}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

/**
 * Write a temporary GitLab-direct scoped .npmrc (see buildGitlabNpmrcContent) and
 * return its path + cleanup handle. Anonymous-tolerant: pass `token: null` for a
 * token-free (public) install, or a PAT to authenticate a private read.
 */
export function writeGitlabScopedNpmrc(
  entries: GitlabScopeEntry[],
  token: string | null
): TempNpmrc {
  const dir = mkdtempSync(join(tmpdir(), 'skit-npmrc-gitlab-'));
  const path = join(dir, '.npmrc');
  writeFileSync(path, buildGitlabNpmrcContent(entries, token), 'utf-8');
  return {
    path,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors — it's a temp dir.
      }
    },
  };
}
