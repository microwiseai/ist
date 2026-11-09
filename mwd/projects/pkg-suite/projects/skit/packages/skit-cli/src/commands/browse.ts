import chalk from 'chalk';
import { getGitlabHost, GITLAB_PACKAGES_LIST_QUERY, hasGitlabNextPage } from '../lib.js';
import { resolveAmbientGitlabToken } from '../distkit/kit-executor.js';

/**
 * `skit browse <group> [--scope @ist] [--json]` (P2-B generalization).
 *
 * group-PRIMARY: the positional arg is a real GitLab GROUP PATH (e.g.
 * `microwiseai`, `microwiseai/sub`) — NOT a scope. `--scope` is an optional exact
 * filter. Host comes from the P2 chain (getGitlabHost: IST_GITLAB_HOST → skit
 * config → gitlab.com); the ambient GitLab token (resolveAmbientGitlabToken) is
 * attached when present, else the listing is anonymous (public groups work
 * token-free). No gitlab-config binary, no gitlab.com hardcode, no name heuristics.
 */
export interface BrowseOptions {
  json?: boolean;
  /** optional scope filter, e.g. '@ist' (exact, via the generic `scope__` prefix). */
  scope?: string;
  /** optional GitLab host override (else the getGitlabHost chain). */
  host?: string;
}

interface GitLabPackage {
  id: number;
  name: string;
  version: string;
  package_type: string;
  created_at: string;
}

/**
 * Map a scope to the GENERIC package-name prefix skit publishes under
 * (`toRegistryFormat`: '@ist' → 'ist__', '@mwd-tools' → 'mwd-tools__'). Exact —
 * replaces the old `includes('skit')` heuristic. @internal Exported for testing.
 */
export function scopePrefix(scope: string): string {
  return scope.replace(/^@/, '') + '__';
}

/**
 * Reconstruct a display name from a generic `scope__name` package name:
 * 'ist__foo-kit' → '@ist/foo-kit'. Names without the `__` separator are shown
 * as-is. @internal Exported for testing.
 */
export function toDisplayName(genericName: string): string {
  const i = genericName.indexOf('__');
  if (i === -1) return genericName;
  return '@' + genericName.slice(0, i) + '/' + genericName.slice(i + 2);
}

/** Build request headers: PRIVATE-TOKEN when a token is present (else anonymous). */
function authHeaders(token: string | null): Record<string, string> {
  return token ? { 'PRIVATE-TOKEN': token } : {};
}

/**
 * Resolve a GitLab group PATH → numeric id. Anonymous for a public group; a
 * token (when present) enables private groups. @internal Exported for testing.
 */
export async function resolveGroupId(
  host: string,
  group: string,
  token: string | null
): Promise<number> {
  const url = `https://${host}/api/v4/groups/${encodeURIComponent(group)}`;
  const res = await fetch(url, { headers: authHeaders(token) });
  if (res.status === 404) {
    throw new Error(`GitLab group '${group}' not found on ${host}.`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error(
      `Not authorized to read group '${group}' on ${host} — it may be private ` +
        `(set GITLAB_TOKEN or configure a glpkg token).`
    );
  }
  if (!res.ok) {
    throw new Error(`GitLab API error resolving group '${group}': ${res.status} ${res.statusText}`);
  }
  const data = (await res.json()) as { id: number };
  return data.id;
}

/**
 * List the group's generic packages (paginated). @internal Exported for testing.
 */
export async function listGenericPackages(
  host: string,
  groupId: number,
  token: string | null
): Promise<GitLabPackage[]> {
  const headers = authHeaders(token);
  const all: GitLabPackage[] = [];
  // Newest first; continue ONLY while x-next-page is set (see GITLAB_PACKAGES_LIST_QUERY).
  // Cap at 50 pages (5000 packages) as a runaway guard.
  for (let page = 1; page <= 50; page++) {
    const url =
      `https://${host}/api/v4/groups/${groupId}/packages` +
      `?package_type=generic&${GITLAB_PACKAGES_LIST_QUERY}&page=${page}`;
    const res = await fetch(url, { headers });
    if (!res.ok) {
      throw new Error(`GitLab API error listing packages: ${res.status} ${res.statusText}`);
    }
    const batch = (await res.json()) as GitLabPackage[];
    all.push(...batch);
    if (!hasGitlabNextPage(res)) break;
  }
  return all;
}

/** Dedupe by name, keeping the newest by created_at. @internal Exported for testing. */
export function latestByName(packages: GitLabPackage[]): GitLabPackage[] {
  const grouped = new Map<string, GitLabPackage>();
  for (const pkg of packages) {
    const existing = grouped.get(pkg.name);
    if (!existing || new Date(pkg.created_at) > new Date(existing.created_at)) {
      grouped.set(pkg.name, pkg);
    }
  }
  return Array.from(grouped.values());
}

/**
 * Browse command handler — list a GitLab group's generic (skit) packages.
 */
export async function browseCommand(group: string, options: BrowseOptions): Promise<void> {
  // Clean-break migration: the arg is now a GROUP path, not a scope. An @-prefixed
  // arg is almost certainly the old scope usage — warn + hint, then attempt the
  // @-stripped value as a group path.
  let groupPath = group;
  if (group.startsWith('@')) {
    console.error(
      chalk.yellow(
        `⚠ 'skit browse' now takes a GitLab GROUP path, not a scope.\n` +
          `  e.g. skit browse <group> --scope ${group}`
      )
    );
    groupPath = group.slice(1);
  }

  const host = options.host ?? getGitlabHost();
  const token = resolveAmbientGitlabToken();

  if (!options.json) {
    console.log();
    console.log(
      chalk.cyan(`Browsing generic packages in group '${groupPath}' on ${host}`) +
        (options.scope ? chalk.dim(` (scope ${options.scope})`) : '') +
        chalk.dim(token ? '' : ' [anonymous]')
    );
    console.log();
  }

  try {
    const groupId = await resolveGroupId(host, groupPath, token);
    const packages = await listGenericPackages(host, groupId, token);

    const filtered = options.scope
      ? packages.filter((p) => p.name.startsWith(scopePrefix(options.scope!)))
      : packages;
    const unique = latestByName(filtered);

    if (options.json) {
      console.log(
        JSON.stringify(
          unique.map((p) => ({
            name: toDisplayName(p.name),
            raw: p.name,
            version: p.version,
            created_at: p.created_at,
          })),
          null,
          2
        )
      );
      return;
    }

    if (unique.length === 0) {
      console.log(
        chalk.yellow(
          `No generic packages found in '${groupPath}'` +
            (options.scope ? ` for scope ${options.scope}` : '')
        )
      );
      return;
    }

    console.log(chalk.green(`Found ${unique.length} package(s):`));
    console.log();
    for (const pkg of unique) {
      console.log(chalk.bold(`  ${toDisplayName(pkg.name)}`) + chalk.dim(`@${pkg.version}`));
    }
    console.log();
  } catch (error) {
    console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
