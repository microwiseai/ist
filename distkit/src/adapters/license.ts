/**
 * LicenseAccessPort adapters — access-sync via the license-mgr interface.
 *
 * ★ CONTRACT (license-mgr CONVERGED, 2026-08-08): WRITE access-sync is a
 * `POST {LICENSE_API_BASE_URL}/api/admin/package-access/with-deps` authenticated
 * with `Authorization: Bearer <GitLab PAT>` (the group's Owner/Maintainer PAT,
 * access_level ≥ 40). The admin-key (`X-Admin-Api-Key`) is READ-only and is NOT
 * used here — distkit only writes, so only a PAT is required. The PAT is
 * INJECTED (env / callback), never a bundled constant.
 *
 * ★ Payload: `scope` (derived from the package name; server force-replaces with
 * the owned scope) + `packageName` (scope stripped) + `accessLevel` (= the
 * observed AccessTier; there is NO separate `tier` field) + `version?`
 * (omitted ⇒ server defaults to "latest") + `dependencies?` (FLAT full names;
 * empty/omitted ⇒ server AUTO-resolves, non-empty ⇒ MANUAL).
 *
 * ★ 201 partial success (silent-success FORBIDDEN): a 201 whose body carries a
 * non-empty `skippedDeps` (deps under a group scope this PAT does not own) means
 * those deps were NOT registered. This adapter THROWS
 * {@link LicenseAccessSkippedDepsError} so core surfaces it as a coordination
 * point ({@link AccessSyncCoordinationError}, cause preserved) — never a silent
 * "201 ⇒ done".
 *
 * ★ Failure map (404/409 are NOT part of this contract and are intentionally
 * absent): 400 (missing/invalid field) · 401 MISSING_BEARER · 403
 * NAMESPACE_NOT_OWNED · 403 OWNER_MISMATCH (may fire on a dep AFTER the main
 * write ⇒ partial state) · 5xx · network. Each throws
 * {@link LicenseAccessRequestError} with a stable `code`; core wraps it in an
 * {@link AccessSyncCoordinationError} (cause preserved). This seam NEVER absorbs.
 *
 * The upsert on `(scope, package_name)` is idempotent, so a retry after a
 * surfaced coordination failure is safe.
 */
import type { AccessSyncRequest, LicenseAccessPort } from '../ports.js';

/** The documented license-mgr service base URL (overridable via options). */
export const DEFAULT_LICENSE_API_BASE_URL = 'https://license-api.sisung-kim1.workers.dev';

/** The with-deps write endpoint path (appended to the base URL). */
export const PACKAGE_ACCESS_WITH_DEPS_PATH = '/api/admin/package-access/with-deps';

/** Stable machine codes for every license-mgr failure branch. */
export type LicenseAccessErrorCode =
  | 'BAD_REQUEST' // 400 — missing/invalid field
  | 'MISSING_BEARER' // 401 — no/invalid PAT
  | 'NAMESPACE_NOT_OWNED' // 403 — scope not owned by the PAT's user
  | 'OWNER_MISMATCH' // 403 — owner mismatch (may be a partial state on a dep)
  | 'FORBIDDEN' // 403 — other/undisambiguated
  | 'SERVER_ERROR' // 5xx
  | 'NETWORK' // fetch/transport failure
  | 'UNEXPECTED_STATUS'; // any other non-2xx

/**
 * A GitLab PAT source: a literal string, or a (possibly async) callback. The
 * callback form lets the caller pull the token from a secret store / env without
 * this adapter knowing any issuer. Bundled constants are forbidden.
 */
export type PatSource = string | (() => string | Promise<string>);

/** The 201 response body shape (license-mgr contract). */
export interface WithDepsResponse {
  main?: unknown;
  dependencies?: unknown[];
  totalCreated?: number;
  autoResolved?: boolean;
  /** deps skipped because their group scope is not owned by this PAT. */
  skippedDeps?: unknown[];
}

/** Thrown by {@link PlaceholderLicenseAccessPort} — no PAT/port was injected. */
export class LicenseAccessNotImplementedError extends Error {
  readonly code = 'LICENSE_ACCESS_NOT_IMPLEMENTED' as const;
  constructor(request: AccessSyncRequest) {
    super(
      `LicenseAccessPort is not wired: access-sync for "${request.pkg}@${request.version}" ` +
        `cannot proceed. Inject a real license port (e.g. FetchLicenseAccessAdapter with a ` +
        `GitLab PAT) before an execute-mode release.`,
    );
    this.name = 'LicenseAccessNotImplementedError';
    Object.setPrototypeOf(this, LicenseAccessNotImplementedError.prototype);
  }
}

/** A license-mgr HTTP/transport failure — carries a branchable `code`. */
export class LicenseAccessRequestError extends Error {
  readonly code: LicenseAccessErrorCode;
  /** HTTP status (undefined for a NETWORK failure). */
  readonly status?: number;
  /** raw response body (best-effort), for diagnostics. */
  readonly responseBody?: string;
  constructor(
    code: LicenseAccessErrorCode,
    message: string,
    opts: { status?: number; responseBody?: string; cause?: unknown } = {},
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'LicenseAccessRequestError';
    this.code = code;
    this.status = opts.status;
    this.responseBody = opts.responseBody;
    Object.setPrototypeOf(this, LicenseAccessRequestError.prototype);
  }
}

/**
 * A 201 that skipped one or more deps. Surfaced (never swallowed) so the missing
 * dep registrations become a visible coordination point rather than a silent gap
 * after an otherwise-successful main write.
 */
export class LicenseAccessSkippedDepsError extends Error {
  readonly code = 'SKIPPED_DEPS' as const;
  /** the dep identifiers the server reported as skipped (unowned scope). */
  readonly skippedDeps: readonly unknown[];
  /** the full 201 body, for diagnostics. */
  readonly response: WithDepsResponse;
  constructor(pkg: string, version: string, response: WithDepsResponse) {
    const skipped = response.skippedDeps ?? [];
    super(
      `access-sync for "${pkg}@${version}" returned 201 but skipped ${skipped.length} ` +
        `dependency(ies): ${JSON.stringify(skipped)}. These deps live under a group scope this ` +
        `PAT does not own, so their access was NOT registered. This is a coordination point — ` +
        `resolve scope ownership (or register those deps under their owner) and retry.`,
    );
    this.name = 'LicenseAccessSkippedDepsError';
    this.skippedDeps = skipped;
    this.response = response;
    Object.setPrototypeOf(this, LicenseAccessSkippedDepsError.prototype);
  }
}

/** Options for {@link FetchLicenseAccessAdapter}. */
export interface FetchLicenseAccessOptions {
  /**
   * GitLab PAT source (string or callback). REQUIRED — no bundled credential.
   * An empty token is refused fail-loud (would otherwise become a MISSING_BEARER
   * round-trip).
   */
  token: PatSource;
  /** license-mgr base URL; default {@link DEFAULT_LICENSE_API_BASE_URL}. */
  baseUrl?: string;
  /** injectable fetch (for tests / non-global environments); default `fetch`. */
  fetchImpl?: typeof fetch;
}

/** Split `@scope/name` into `{ scope, packageName }`; fail-loud if unscoped. */
export function splitScopedName(pkg: string): { scope: string; packageName: string } {
  if (pkg.startsWith('@')) {
    const slash = pkg.indexOf('/');
    if (slash > 1 && slash < pkg.length - 1) {
      return { scope: pkg.slice(0, slash), packageName: pkg.slice(slash + 1) };
    }
  }
  throw new LicenseAccessRequestError(
    'BAD_REQUEST',
    `access-sync requires a scoped package name ("@scope/name") to derive the owned scope, ` +
      `but received "${pkg}". The license-mgr contract requires a "scope" field.`,
  );
}

/**
 * Real, fetch-based license access adapter (license-mgr CONVERGED contract).
 * Constructs the with-deps payload from an {@link AccessSyncRequest}, POSTs it
 * with the injected Bearer PAT, and enforces the "201 + skippedDeps must be
 * surfaced" invariant. Any failure throws (never absorbed) so core turns it into
 * a coordination point.
 */
export class FetchLicenseAccessAdapter implements LicenseAccessPort {
  private readonly token: PatSource;
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: FetchLicenseAccessOptions) {
    this.token = opts.token;
    const base = (opts.baseUrl ?? DEFAULT_LICENSE_API_BASE_URL).replace(/\/+$/, '');
    this.endpoint = `${base}${PACKAGE_ACCESS_WITH_DEPS_PATH}`;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async bearer(): Promise<string> {
    const raw = typeof this.token === 'function' ? await this.token() : this.token;
    if (!raw) {
      throw new LicenseAccessRequestError(
        'MISSING_BEARER',
        `license access-sync: the injected GitLab PAT source produced an empty token. Refusing ` +
          `to send an unauthenticated write (would fail 401 MISSING_BEARER at the server).`,
      );
    }
    return raw;
  }

  /** Build the with-deps payload from the core request (scope-derived). */
  buildPayload(request: AccessSyncRequest): Record<string, unknown> {
    const { scope, packageName } = splitScopedName(request.pkg);
    const payload: Record<string, unknown> = {
      scope,
      packageName,
      // accessLevel IS the tier (no separate `tier` field).
      accessLevel: request.accessTier,
    };
    // Explicit numeric groupId ⇒ wire `group` (license-mgr body.group contract,
    // 2026-08-14): forwarded ONLY when it is a finite number, since the server
    // accepts `body.group` as a JSON number and treats any non-numeric value as
    // absent (⇒ scope→group fallback). Omitted here ⇒ server fallback (harmless).
    // The routing `group` SLUG is a DIFFERENT concept and is never sent here.
    if (typeof request.groupId === 'number' && Number.isFinite(request.groupId)) {
      payload.group = request.groupId;
    }
    // version omitted ⇒ server "latest"; we always know the concrete version.
    if (request.version) payload.version = request.version;
    // Non-empty ⇒ MANUAL; empty/omitted ⇒ server AUTO-resolves the closure.
    if (request.deps && request.deps.length > 0) {
      payload.dependencies = [...request.deps];
    }
    return payload;
  }

  async syncWithDeps(request: AccessSyncRequest): Promise<void> {
    const payload = this.buildPayload(request);
    const token = await this.bearer();

    let res: Response;
    try {
      res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
      });
    } catch (cause) {
      // Transport failure (DNS/connection/abort) — surface, do not absorb.
      throw new LicenseAccessRequestError(
        'NETWORK',
        `license access-sync for "${request.pkg}@${request.version}" failed at the transport ` +
          `layer (no HTTP response). Cause: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }

    const bodyText = await safeText(res);

    if (res.status >= 200 && res.status < 300) {
      const body = safeJson(bodyText) as WithDepsResponse | undefined;
      const skipped = body?.skippedDeps;
      if (Array.isArray(skipped) && skipped.length > 0) {
        // 201-but-partial: MUST surface, never a silent success.
        throw new LicenseAccessSkippedDepsError(request.pkg, request.version, body ?? {});
      }
      return; // fully registered.
    }

    throw this.mapFailure(request, res.status, bodyText);
  }

  /** Map a non-2xx status to a stable, branchable error (no 404/409 in contract). */
  private mapFailure(request: AccessSyncRequest, status: number, bodyText: string): LicenseAccessRequestError {
    const where = `"${request.pkg}@${request.version}"`;
    const suffix = bodyText ? ` Body: ${truncate(bodyText, 500)}` : '';
    if (status === 400) {
      return new LicenseAccessRequestError(
        'BAD_REQUEST',
        `license access-sync for ${where} rejected with 400 (missing/invalid field).${suffix}`,
        { status, responseBody: bodyText },
      );
    }
    if (status === 401) {
      return new LicenseAccessRequestError(
        'MISSING_BEARER',
        `license access-sync for ${where} rejected with 401 MISSING_BEARER — the GitLab PAT is ` +
          `missing/invalid or lacks group access_level ≥ 40.${suffix}`,
        { status, responseBody: bodyText },
      );
    }
    if (status === 403) {
      const code = classify403(bodyText);
      const label =
        code === 'OWNER_MISMATCH'
          ? `403 OWNER_MISMATCH — the scope is owned by a different user (if this fired on a dep ` +
            `AFTER the main write, the registration is in a PARTIAL state; retry is idempotent)`
          : code === 'NAMESPACE_NOT_OWNED'
            ? `403 NAMESPACE_NOT_OWNED — this PAT's user does not own the target scope`
            : `403 Forbidden`;
      return new LicenseAccessRequestError(
        code,
        `license access-sync for ${where} rejected with ${label}.${suffix}`,
        { status, responseBody: bodyText },
      );
    }
    if (status >= 500) {
      return new LicenseAccessRequestError(
        'SERVER_ERROR',
        `license access-sync for ${where} failed with server error ${status}.${suffix}`,
        { status, responseBody: bodyText },
      );
    }
    return new LicenseAccessRequestError(
      'UNEXPECTED_STATUS',
      `license access-sync for ${where} returned unexpected status ${status} (404/409 are not ` +
        `part of this contract).${suffix}`,
      { status, responseBody: bodyText },
    );
  }
}

/** Disambiguate a 403 body into the two contract codes; default NAMESPACE_NOT_OWNED. */
function classify403(bodyText: string): 'NAMESPACE_NOT_OWNED' | 'OWNER_MISMATCH' | 'FORBIDDEN' {
  const hay = bodyText.toUpperCase();
  if (hay.includes('OWNER_MISMATCH')) return 'OWNER_MISMATCH';
  if (hay.includes('NAMESPACE_NOT_OWNED')) return 'NAMESPACE_NOT_OWNED';
  return 'FORBIDDEN';
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '';
  }
}

function safeJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * Fail-loud placeholder: throws on use so a release that forgets to inject a real
 * license port fails LOUD (never silently skips access registration). Use in
 * execute builds until a real port is injected.
 */
export class PlaceholderLicenseAccessPort implements LicenseAccessPort {
  syncWithDeps(request: AccessSyncRequest): never {
    throw new LicenseAccessNotImplementedError(request);
  }
}

/**
 * Records requests and returns — for plan/dry-run and tests ONLY. Must never be
 * used for a real publish (it would silently skip access registration).
 */
export class NoopLicenseAccessPort implements LicenseAccessPort {
  readonly requests: AccessSyncRequest[] = [];
  async syncWithDeps(request: AccessSyncRequest): Promise<void> {
    this.requests.push(request);
  }
}
