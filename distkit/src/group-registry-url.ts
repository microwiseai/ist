/**
 * Group-level GitLab package registry URL builder (group=registry model).
 *
 * Builds the GitLab GROUP-level package registry base URL from a numeric
 * `gitlabGroupId` (the registry-unit authority authored on a
 * `RegistryEntry.gitlabGroupId` / `PackageOrigin.gitlabGroupId`). This is the
 * concrete `urlSource: 'gitlab-registry'` address for a `gitlab-direct` /
 * `gitlab-pypi` install — for PUBLIC packages it is anonymously readable
 * (see the routing-matrix [GL]/public row).
 *
 * Format mirrors the GitLab group npm/pypi endpoints (and glpkg
 * `adapters.npm buildGroupRegistryUrl`):
 *   `{host}/api/v4/groups/{gitlabGroupId}/-/packages/{ecosystem}/`
 *
 * ★ Host-agnostic invariant (same as {@link createFetchGitLabApiPort}): there is
 * NO bundled `gitlab.com` default — the caller passes the host explicitly. `host`
 * may be a bare host (`gitlab.com`) or a full origin (`https://gitlab.com`); a
 * bare host is normalized to `https://`.
 */
import type { Ecosystem } from '@microwiseai/distkit-schema';

/**
 * @param host  GitLab host or origin, e.g. `gitlab.com` or `https://gitlab.com`.
 *   REQUIRED (no bundled default). A trailing slash is tolerated.
 * @param gitlabGroupId  numeric GitLab group id (registry-unit authority).
 * @param ecosystem  package ecosystem path segment; defaults to `'npm'` (C4).
 * @returns the group-level registry base URL with a trailing slash.
 * @throws if `gitlabGroupId` is not a positive integer, or `host` is empty.
 */
export function buildGroupRegistryUrl(
  host: string,
  gitlabGroupId: number,
  ecosystem: Ecosystem = 'npm',
): string {
  if (typeof host !== 'string' || host.trim() === '') {
    throw new Error('buildGroupRegistryUrl: host is required (no bundled gitlab.com default).');
  }
  if (!Number.isInteger(gitlabGroupId) || gitlabGroupId <= 0) {
    throw new Error(
      `buildGroupRegistryUrl: gitlabGroupId must be a positive integer (got ${gitlabGroupId}).`,
    );
  }
  // Normalize: add https:// for a bare host; strip any trailing slash(es).
  const withScheme = /^https?:\/\//i.test(host) ? host : `https://${host}`;
  const base = withScheme.replace(/\/+$/, '');
  return `${base}/api/v4/groups/${gitlabGroupId}/-/packages/${ecosystem}/`;
}
