import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { npmrcAuthKey } from './temp-npmrc.js';

/**
 * Auth inheritance for the temporary proxy .npmrc (installNpmDeps).
 *
 * installNpmDeps points npm at a throwaway scoped .npmrc via
 * `NPM_CONFIG_USERCONFIG`, which makes npm IGNORE the user's own ~/.npmrc —
 * including its `//<proxy>/:_authToken=` line. A logged-in user therefore hit
 * the proxy anonymously (401 Authentication required on a private dep).
 *
 * This module carries the user's proxy auth into the temp .npmrc WITHOUT ever
 * writing a token value to disk:
 *   - a user line already in env-reference form (`${VAR}`) is copied verbatim
 *     (only when every referenced VAR is set — npm fails hard on an unset ref);
 *   - a PLAINTEXT user token is moved into a child-process env var
 *     (`SKIT_NPM_AUTH_<n>`) and the temp .npmrc gets `${SKIT_NPM_AUTH_<n>}`;
 *   - with no user line, an `IST_SESSION_TOKEN` env (the IST session token the
 *     proxy accepts as Bearer) yields a `${IST_SESSION_TOKEN}` reference line.
 * With none of these, no auth line is produced — the anonymous behavior is
 * unchanged.
 */

/** Env var that carries the IST session token the registry-proxy accepts. */
export const IST_SESSION_TOKEN_ENV = 'IST_SESSION_TOKEN';

/** Prefix for the child-only env vars that carry a plaintext user token. */
export const SKIT_NPM_AUTH_ENV_PREFIX = 'SKIT_NPM_AUTH_';

export interface InheritedNpmAuth {
  /** `.npmrc` lines to append — env references only, never a token value. */
  lines: string[];
  /** Extra env for the npm child process (plaintext tokens live ONLY here). */
  env: Record<string, string>;
}

/**
 * Path of the user's npm config as npm itself would pick it: the ORIGINAL
 * `NPM_CONFIG_USERCONFIG` (case-insensitive, as npm reads it) or `~/.npmrc`.
 */
export function resolveUserNpmrcPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.NPM_CONFIG_USERCONFIG ?? env.npm_config_userconfig;
  if (override && override.trim() !== '') return override;
  return join(env.HOME && env.HOME.trim() !== '' ? env.HOME : homedir(), '.npmrc');
}

/** Normalize an npmrc auth key / registry nerf-dart to end with exactly one '/'. */
function withTrailingSlash(key: string): string {
  return key.replace(/\/+$/, '') + '/';
}

const ENV_REF = /\$\{([^}]+)\}/g;

/** Names of the `${VAR}` references in a value (npm's `${VAR}` / `${VAR?}` forms). */
function envRefs(value: string): string[] {
  return [...value.matchAll(ENV_REF)].map((m) => m[1].replace(/\?$/, ''));
}

/**
 * Build the auth lines + child env that let a temp .npmrc authenticate against
 * `registryUrl` the same way the user's own npm config would. Pure given its
 * inputs (`npmrcContent` is the user's npmrc body, or null when unreadable).
 * Exported for tests.
 */
export function buildInheritedNpmAuth(
  registryUrl: string,
  npmrcContent: string | null,
  env: NodeJS.ProcessEnv = process.env
): InheritedNpmAuth {
  const registryKey = withTrailingSlash(npmrcAuthKey(registryUrl));
  const lines: string[] = [];
  const childEnv: Record<string, string> = {};
  let n = 0;

  for (const raw of (npmrcContent ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    // `//host/path/:_authToken=value` (whitespace around '=' tolerated by npm's ini).
    const m = /^(\/\/[^\s=]+?):_authToken\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1];
    const value = m[2].trim().replace(/^(["'])(.*)\1$/, '$2');
    if (value === '') continue;
    // npm applies an auth key to every registry URL at or beneath its path.
    if (!registryKey.startsWith(withTrailingSlash(key))) continue;

    const refs = envRefs(value);
    if (refs.length > 0) {
      // Env-reference form: copy as-is, but only if resolvable — npm aborts the
      // whole install on an unset `${VAR}`, which would regress the anonymous path.
      if (refs.every((r) => (env[r] ?? '') !== '')) lines.push(`${key}:_authToken=${value}`);
      continue;
    }
    // Plaintext token: keep it OFF disk — pass it to the child via env only.
    const varName = `${SKIT_NPM_AUTH_ENV_PREFIX}${n++}`;
    childEnv[varName] = value;
    lines.push(`${key}:_authToken=\${${varName}}`);
  }

  if (lines.length === 0 && (env[IST_SESSION_TOKEN_ENV] ?? '') !== '') {
    lines.push(`${registryKey}:_authToken=\${${IST_SESSION_TOKEN_ENV}}`);
  }

  return { lines, env: childEnv };
}

/**
 * Read the user's npm config (see {@link resolveUserNpmrcPath}) and build the
 * inherited auth for `registryUrl`. A missing/unreadable config is not an error
 * (it just contributes no lines).
 */
export function resolveInheritedNpmAuth(
  registryUrl: string,
  env: NodeJS.ProcessEnv = process.env
): InheritedNpmAuth {
  let content: string | null = null;
  try {
    content = readFileSync(resolveUserNpmrcPath(env), 'utf-8');
  } catch {
    content = null;
  }
  return buildInheritedNpmAuth(registryUrl, content, env);
}

/**
 * Strip credentials from a URL for display: userinfo and the query string are
 * dropped (tokens never belong in a reported URL). Non-URLs are returned as-is.
 */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * Remove anything token-shaped from free text before it is surfaced: the given
 * secret values, `_authToken=`/`_auth=` values, and `Bearer`/`token` headers.
 */
export function redactSecrets(text: string, secrets: string[] = []): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join('<redacted>');
  }
  return out
    .replace(/(_authToken\s*=\s*)(?!\$\{)\S+/gi, '$1<redacted>')
    .replace(/(_auth\s*=\s*)(?!\$\{)\S+/gi, '$1<redacted>')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/g, '$1<redacted>')
    .replace(/\bglpat-[A-Za-z0-9_-]+/g, '<redacted>');
}

/** Actionable hint for an HTTP status from a registry. */
export function httpStatusHint(status: number): string {
  if (status === 401) {
    return (
      'authentication required — log in (IST session: IST_SESSION_TOKEN) or add an ' +
      '`//<registry>/:_authToken=${VAR}` line to your ~/.npmrc'
    );
  }
  if (status === 403) {
    return 'access denied — you are authenticated but not entitled to this package';
  }
  if (status === 404) return 'not found on the registry (or hidden from this caller)';
  return '';
}

/**
 * Format a registry HTTP failure: `HTTP <status> [<statusText>] <METHOD> <url>`
 * plus a hint for 401/403. The URL is always redacted.
 */
export function formatHttpFailure(
  status: number,
  url: string,
  opts: { statusText?: string; method?: string } = {}
): string {
  const text = opts.statusText ? ` ${opts.statusText}` : '';
  const method = opts.method ? `${opts.method} ` : '';
  const hint = httpStatusHint(status);
  return `HTTP ${status}${text} — ${method}${redactUrl(url)}${hint ? ` (${hint})` : ''}`;
}

export interface NpmHttpFailure {
  status: number;
  method?: string;
  url?: string;
}

/**
 * Pull the HTTP status + URL out of npm's error output, e.g.
 *   `npm error 401 Unauthorized - GET https://proxy/@scope%2fpkg - Authentication required`
 *   `npm ERR! 404 Not Found - GET https://proxy/@scope%2fpkg - Not found`
 *   `npm error code E403`
 * Returns null when npm's output carries no HTTP status.
 */
export function parseNpmHttpFailure(output: string): NpmHttpFailure | null {
  const full = /\b([45]\d\d)\b[^\n]*?\s-\s(GET|PUT|POST|HEAD|DELETE)\s+(https?:\/\/\S+)/.exec(output);
  if (full) return { status: Number(full[1]), method: full[2], url: full[3] };
  const code = /\bcode E([45]\d\d)\b/.exec(output);
  if (code) {
    const url = /(https?:\/\/[^\s'"]+)/.exec(output);
    return { status: Number(code[1]), ...(url ? { url: url[1] } : {}) };
  }
  return null;
}

/**
 * Build the error message for a failed `npm install -g` batch: surfaces the
 * real HTTP status + (redacted) URL when npm reports one, with an auth hint for
 * 401/403, and redacts any token material from npm's own output.
 */
export function formatNpmInstallError(
  specs: string[],
  rawMessage: string,
  secrets: string[] = []
): string {
  const safe = redactSecrets(rawMessage, secrets);
  const http = parseNpmHttpFailure(safe);
  const head = `Failed to install npm dependencies [${specs.join(', ')}]`;
  if (!http) return `${head}: ${safe}`;
  const where = http.url
    ? formatHttpFailure(http.status, http.url, { method: http.method })
    : `HTTP ${http.status}${httpStatusHint(http.status) ? ` (${httpStatusHint(http.status)})` : ''}`;
  return `${head}: registry returned ${where}\n${safe}`;
}

/**
 * A registry HTTP failure carrying the real status + (redacted) URL, so callers
 * can branch on it (e.g. 401/403 → fall back to another source) without
 * parsing message text.
 */
export class RegistryHttpError extends Error {
  readonly status: number;
  readonly url: string;
  constructor(message: string, status: number, url: string) {
    super(message);
    this.name = 'RegistryHttpError';
    this.status = status;
    this.url = redactUrl(url);
  }
}

/** True for a 401/403 (auth / entitlement) registry failure. */
export function isAuthDenied(error: unknown): error is RegistryHttpError {
  return error instanceof RegistryHttpError && (error.status === 401 || error.status === 403);
}
