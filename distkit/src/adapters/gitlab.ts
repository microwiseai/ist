/**
 * ============================================================================
 *  GitLab read-only API adapter (ADR0005 P2 / D-2.1) — the ONLY I/O here.
 * ============================================================================
 *
 * A concrete {@link GitLabApiPort} over HTTP + a resolve-time {@link GitLabEnrichFn}
 * built on top of it. Mirrors `adapters/npm.ts` EXACTLY:
 *   ★ I/O boundary: lives under `./adapters`; uses ONLY `fetch` (Node18+ built-in
 *     — NO package dependency) + relative core imports. The core `.` entry stays
 *     zero-dep and I/O-free.
 *   ★ Author-parameterized: the GitLab base url + PAT are INJECTED via
 *     {@link FetchGitLabApiOptions} — there is NO `gitlab.com` (or any host)
 *     hardcoded. The same adapter serves any GitLab instance by swapping opts.
 *   ★ Fail-loud: a non-2xx surfaces as {@link GitLabApiError}, never a silent null.
 *
 * Two-part design (ADR §B-1):
 *   (a) npm-in-GitLab CLOSURE resolution needs NO new adapter — a GitLab npm
 *       registry is just a `PackumentPort` with an injected GitLab url + PAT
 *       (`createNpmAdapter(createFetchPackumentPort({registryUrl, token}))`).
 *   (b) This adapter is the GitLab-specific ENRICH: group-path → numeric
 *       projectId/groupId, visibility → accessTier, tag → version candidates.
 *       It is a resolve-time helper, NOT the walker.
 */
import type {
  GitLabApiPort,
  GitLabEnrichFn,
  GitLabPackument,
  GitLabProject,
  GitLabTag,
} from '../ports.js';
import { encodePackageName } from './npm.js';

/** Fail-loud error for a GitLab API miss / non-2xx / transport failure. */
export class GitLabApiError extends Error {
  readonly code = 'GITLAB_API' as const;
  constructor(message: string) {
    super(message);
    this.name = 'GitLabApiError';
    Object.setPrototypeOf(this, GitLabApiError.prototype);
  }
}

/** Options for {@link createFetchGitLabApiPort}. */
export interface FetchGitLabApiOptions {
  /**
   * INJECTED GitLab base url (e.g. `https://gitlab.example.com` or a self-hosted
   * host). REQUIRED — there is NO bundled `gitlab.com` default (author-parameterized
   * invariant; the whole point of the seam is host-agnosticism).
   */
  baseUrl: string;
  /**
   * GitLab Personal Access Token — sent as the `PRIVATE-TOKEN` header (GitLab's
   * canonical REST + npm-registry auth). Optional: a fully public read needs none.
   */
  token?: string;
  /** injectable fetch (defaults to global `fetch`) — tests inject a stub. */
  fetchImpl?: typeof fetch;
  /** per-request timeout (ms). Default 15000. */
  timeoutMs?: number;
}

/** GitLab REST project shape (only the fields the port maps are typed). */
interface RawGitLabProject {
  id: number;
  path_with_namespace?: string;
  path?: string;
  visibility?: string;
  namespace?: { id?: number };
}

/**
 * A real {@link GitLabApiPort} over HTTP. Base url + PAT are INJECTED here (never
 * bundled), so one port serves any GitLab instance. Endpoints:
 *   - getProject  → `GET {base}/api/v4/projects/{urlEncoded(path)}`
 *   - getTags     → `GET {base}/api/v4/projects/{projectId}/repository/tags`
 *   - getPackument→ `GET {base}/api/v4/packages/npm/{encoded(name)}` (GitLab npm
 *                    registry packument; reuses the npm packument shape)
 * Fail-loud on any non-2xx.
 */
export function createFetchGitLabApiPort(opts: FetchGitLabApiOptions): GitLabApiPort {
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 15000;
  const base = opts.baseUrl.replace(/\/+$/, '');

  const getJson = async (url: string, what: string): Promise<unknown> => {
    if (!doFetch) {
      throw new GitLabApiError('gitlab: no fetch implementation available (inject fetchImpl).');
    }
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (opts.token) headers['PRIVATE-TOKEN'] = opts.token;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await doFetch(url, { headers, signal: controller.signal });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new GitLabApiError(
          `gitlab: API returned ${res.status} for ${what} (${body || res.statusText}).`,
        );
      }
      return await res.json();
    } catch (err) {
      if (err instanceof GitLabApiError) throw err;
      throw new GitLabApiError(
        `gitlab: failed to fetch ${what}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    async getProject(groupOrPath: string): Promise<GitLabProject> {
      const url = `${base}/api/v4/projects/${encodeURIComponent(groupOrPath)}`;
      const raw = (await getJson(url, `project "${groupOrPath}"`)) as RawGitLabProject;
      if (raw == null || typeof raw.id !== 'number') {
        throw new GitLabApiError(`gitlab: malformed project response for "${groupOrPath}" (no numeric id).`);
      }
      const project: GitLabProject = {
        id: raw.id,
        path: raw.path_with_namespace ?? raw.path ?? groupOrPath,
        visibility: raw.visibility ?? 'private',
      };
      if (typeof raw.namespace?.id === 'number') project.namespaceId = raw.namespace.id;
      return project;
    },

    async getTags(projectId: number): Promise<GitLabTag[]> {
      const url = `${base}/api/v4/projects/${projectId}/repository/tags`;
      const raw = (await getJson(url, `tags of project ${projectId}`)) as Array<{ name?: unknown }>;
      if (!Array.isArray(raw)) {
        throw new GitLabApiError(`gitlab: malformed tags response for project ${projectId} (not an array).`);
      }
      return raw
        .filter((t): t is { name: string } => typeof t?.name === 'string')
        .map((t) => ({ name: t.name }));
    },

    async getPackument(name: string): Promise<GitLabPackument> {
      const url = `${base}/api/v4/packages/npm/${encodePackageName(name)}`;
      const raw = (await getJson(url, `packument "${name}"`)) as GitLabPackument;
      return { ...raw, 'dist-tags': raw['dist-tags'] ?? {}, versions: raw.versions ?? {} };
    },
  };
}

/**
 * Map a GitLab visibility to an OBSERVED {@link import('../ports.js')} accessTier
 * (§A absorption rule): `public → 'public'`; everything else (`private`/`internal`
 * /unknown) → `'authenticated'` (conservative non-public). Authority for the
 * authoritative tier stays license-mgr — this is an observation only.
 */
function visibilityToAccessTier(visibility: string): 'public' | 'authenticated' {
  return visibility === 'public' ? 'public' : 'authenticated';
}

/**
 * Build a resolve-time {@link GitLabEnrichFn} from a {@link GitLabApiPort}: for a
 * package `name` (a group/project path), read its project and yield the optional
 * numeric `groupId` (namespaceId → §A `gitlabGroupId?`) + observed `accessTier`
 * (visibility absorption). PURE mapping over the port's async reads.
 *
 * The `version` argument is part of the {@link GitLabEnrichFn} contract (consumed
 * by resolve-installed's per-node enrich) but is not needed for the project-level
 * projection; the tag list (getTags) is available for callers that need version
 * validation, but the base enrich intentionally stays a single cheap project read.
 */
export function createGitLabEnrich(port: GitLabApiPort): GitLabEnrichFn {
  return async (name: string, _version: string) => {
    const project = await port.getProject(name);
    const out: { groupId?: number; accessTier?: 'public' | 'authenticated' } = {
      accessTier: visibilityToAccessTier(project.visibility),
    };
    if (typeof project.namespaceId === 'number') out.groupId = project.namespaceId;
    return out;
  };
}
