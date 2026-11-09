/**
 * GenericRegistryPort adapter — generic-artifact existence check + upload.
 *
 * ★ CONTRACT (skit-mgr, 2026-08-08): the PUBLISH host ≠ the READ/proxy host.
 *   - existence check (HEAD) reads through the anonymous READ proxy;
 *   - upload (PUT) targets the GitLab Generic Packages API directly:
 *       `PUT /projects/:id/packages/generic/{pkg}/{version}/{file}` (authenticated),
 *     where `:id` is a NUMERIC project id derived from the group path
 *     (the artifact-index `resolveIndexProjectIdByPath` pattern:
 *     `GET /projects/{urlencoded full path}` → `.id`).
 *
 * This adapter embeds NO base URL — it takes injected URL resolvers (one for the
 * read/proxy HEAD, one for the GitLab PUT), plus an injected digest header name.
 * The GitLab helpers below ({@link resolveGitlabProjectIdByPath},
 * {@link gitlabGenericArtifactUrl}, {@link makeGitlabGenericPutResolver}) build
 * the publish URL against the GitLab API, and are exercised against a mock HTTP
 * server (no real network in tests).
 *
 * ★ Credentialed UPLOAD only: `putGeneric` attaches the headers core resolved
 * from the AuthProvider. `headGeneric` is a plain anonymous read (no body, no
 * credentials) against the proxy.
 */
import { genericArtifactPath } from '../ports.js';
import type {
  GenericArtifactRef,
  GenericHeadResult,
  GenericPutOptions,
  GenericRegistryPort,
} from '../ports.js';

/** Injected: map a generic artifact ref to its absolute URL (may be async). */
export type GenericUrlResolver = (ref: GenericArtifactRef) => string | Promise<string>;

/** A GitLab PAT source: a literal string, or a (possibly async) callback. */
export type GenericTokenSource = string | (() => string | Promise<string>);

/** Options for the fetch-based generic registry adapter. */
export interface FetchGenericOptions {
  /**
   * Resolve the absolute URL for the HEAD existence check — the READ/proxy host.
   * REQUIRED (no bundled base). {@link genericArtifactPath} is re-exported so
   * callers compose the canonical `/generic/{pkg}/{version}/{file}` path.
   */
  resolveUrl: GenericUrlResolver;
  /**
   * Resolve the absolute URL for the PUT upload — the PUBLISH host (GitLab
   * Generic API). If omitted, falls back to {@link resolveUrl} (single-host /
   * test convenience). Use {@link makeGitlabGenericPutResolver} for the real
   * GitLab publish host.
   */
  resolvePutUrl?: GenericUrlResolver;
  /**
   * Response header that carries the stored content digest on a HEAD (e.g.
   * "x-checksum-sha256" or "digest"). When absent, `headGeneric` reports
   * `digest: undefined` (core then refuses an unprovable overwrite — fail-loud).
   */
  digestHeader?: string;
  /** injectable fetch (for tests); default `fetch`. */
  fetchImpl?: typeof fetch;
}

export class FetchGenericRegistryAdapter implements GenericRegistryPort {
  private readonly resolveUrl: GenericUrlResolver;
  private readonly resolvePutUrl: GenericUrlResolver;
  private readonly digestHeader: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: FetchGenericOptions) {
    this.resolveUrl = opts.resolveUrl;
    // Publish host defaults to the read resolver only when not split.
    this.resolvePutUrl = opts.resolvePutUrl ?? opts.resolveUrl;
    this.digestHeader = opts.digestHeader;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async headGeneric(ref: GenericArtifactRef): Promise<GenericHeadResult> {
    // Anonymous read against the proxy host.
    const res = await this.fetchImpl(await this.resolveUrl(ref), { method: 'HEAD' });
    if (res.status === 404) return { exists: false };
    if (res.status >= 200 && res.status < 300) {
      const digest = this.digestHeader ? res.headers.get(this.digestHeader) ?? undefined : undefined;
      return { exists: true, digest };
    }
    // Any other status is ambiguous for an existence check — surface it loudly
    // rather than guessing "absent" (which would risk a clobbering upload).
    throw new Error(
      `generic HEAD for "${ref.pkg}@${ref.version}" (${ref.file}) returned status ${res.status}; ` +
        `cannot determine existence.`,
    );
  }

  async putGeneric(ref: GenericArtifactRef, body: Uint8Array, opts: GenericPutOptions): Promise<void> {
    // Credentialed upload against the GitLab publish host (≠ read proxy).
    const res = await this.fetchImpl(await this.resolvePutUrl(ref), {
      method: 'PUT',
      headers: opts.headers, // core-resolved auth headers (empty = anonymous)
      body: body as unknown as BodyInit,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(
        `generic PUT for "${ref.pkg}@${ref.version}" (${ref.file}) failed with status ${res.status}.`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// GitLab Generic Packages API helpers (publish host).
// ---------------------------------------------------------------------------

/** Options for {@link resolveGitlabProjectIdByPath}. */
export interface GitlabProjectIdOptions {
  /** GitLab API base, e.g. "https://gitlab.com/api/v4" (no trailing slash needed). */
  gitlabApiBase: string;
  /** PAT source for the authenticated project lookup. */
  token: GenericTokenSource;
  /** injectable fetch (for tests); default `fetch`. */
  fetchImpl?: typeof fetch;
}

async function resolveToken(src: GenericTokenSource): Promise<string> {
  const raw = typeof src === 'function' ? await src() : src;
  if (!raw) throw new Error('GitLab project-id lookup: the injected PAT source produced an empty token.');
  return raw;
}

/**
 * Derive a numeric GitLab project id from its full path (the artifact-index
 * `resolveIndexProjectIdByPath` pattern): `GET /projects/{urlencoded path}` and
 * read `.id`. The full path is the repo's group/subgroup/name path (e.g.
 * "microwiseai/distkit"). Fail-loud on non-2xx or a missing/invalid id.
 */
export async function resolveGitlabProjectIdByPath(
  fullPath: string,
  opts: GitlabProjectIdOptions,
): Promise<number> {
  const base = opts.gitlabApiBase.replace(/\/+$/, '');
  const url = `${base}/projects/${encodeURIComponent(fullPath)}`;
  const token = await resolveToken(opts.token);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(
      `GitLab project-id lookup for "${fullPath}" returned status ${res.status} (${url}). ` +
        `Cannot derive the numeric project id for the generic upload.`,
    );
  }
  const body = (await res.json()) as { id?: unknown };
  const id = body?.id;
  if (typeof id !== 'number' || !Number.isInteger(id)) {
    throw new Error(
      `GitLab project-id lookup for "${fullPath}" returned no integer "id" field (got ${JSON.stringify(id)}).`,
    );
  }
  return id;
}

/**
 * Build the GitLab Generic Packages upload URL:
 * `{base}/projects/{id}/packages/generic/{pkg}/{version}/{file}` (segments
 * URI-encoded). Note: GitLab's generic package_name/file_name have naming
 * constraints; the concrete tarball naming is owned by snapshot P5 — this helper
 * only assembles the path from whatever ref the caller provides.
 */
export function gitlabGenericArtifactUrl(
  gitlabApiBase: string,
  projectId: number,
  ref: GenericArtifactRef,
): string {
  const base = gitlabApiBase.replace(/\/+$/, '');
  return (
    `${base}/projects/${projectId}/packages/generic/` +
    `${encodeURIComponent(ref.pkg)}/${encodeURIComponent(ref.version)}/${encodeURIComponent(ref.file)}`
  );
}

/** Options for {@link makeGitlabGenericPutResolver}. */
export interface GitlabPutResolverOptions extends GitlabProjectIdOptions {
  /** the repo's full group path (scope→group), e.g. "microwiseai/distkit". */
  groupPath: string;
}

/**
 * Create a {@link GenericUrlResolver} for the GitLab publish host. The numeric
 * project id is resolved once (from `groupPath`) and memoized, then reused to
 * build each artifact's PUT URL. Feed this as {@link FetchGenericOptions.resolvePutUrl}.
 */
export function makeGitlabGenericPutResolver(opts: GitlabPutResolverOptions): GenericUrlResolver {
  const base = opts.gitlabApiBase.replace(/\/+$/, '');
  let projectIdPromise: Promise<number> | undefined;
  return async (ref: GenericArtifactRef): Promise<string> => {
    if (!projectIdPromise) {
      projectIdPromise = resolveGitlabProjectIdByPath(opts.groupPath, {
        gitlabApiBase: base,
        token: opts.token,
        fetchImpl: opts.fetchImpl,
      });
    }
    const projectId = await projectIdPromise;
    return gitlabGenericArtifactUrl(base, projectId, ref);
  };
}

// Re-export so adapter callers build URLs against the SAME path contract as core.
export { genericArtifactPath };
