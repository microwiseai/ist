/**
 * @ist/skit library API
 *
 * Programmatic access to skit installation functionality.
 * Designed for use by other packages that need to install skits programmatically.
 */

import { execSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { rm, access, stat, mkdir, readdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import * as tar from 'tar';
import * as semver from 'semver';
// Built-in registry proxy URL — the LAST-RESORT fallback of getRegistryUrl's
// resolution chain. Inlined (was @ist/registry-config) so @microwiseai/skit
// installs anonymously from the public registry proxy without an auth-gated
// transitive dependency. Installer-side overrides (IST_REGISTRY_URL /
// SKIT_REGISTRY env, or ~/.config/skit/config.json) take precedence — see
// getRegistryUrl and docs/p1-registry-generalization-design.md.
export const REGISTRY_PROXY_URL = 'https://registry-proxy.sisung-kim1.workers.dev';
import { parseSkitManifest, countComponents, validatePromptInstallPath } from './utils/skit-parser.js';
import { installAllComponents } from './utils/file-copy.js';
import {
  DEFAULT_INSTALL_PATHS,
  type InstallSummary,
  type SkitManifest,
  type SkitDependencies,
  type NpmDependencySpec,
  type NpmDependencySource,
  type ScopeRegistryMapping,
  POLICY_NAME_PATTERN,
  isValidPolicyName,
  readManifestPolicy,
} from './types/skit.js';
import {
  writeScopedNpmrc,
  writeGitlabScopedNpmrc,
  type GitlabScopeEntry,
} from './utils/temp-npmrc.js';
import { loadSkitConfig, getSkitConfigPath } from './utils/skit-config.js';
// P5 distkit adoption (seam-validation): the scope-union algorithm and the
// install-time token/url decision are delegated to distkit's model-level SSOT.
// skit keeps only the `.npmrc`-layer projection (deriveProxyRoutingScopes) and
// the batch execution. See src/distkit/*.
import { deriveRoutingScopes as coreDeriveRoutingScopes } from '@microwiseai/distkit';
import type { RegistryModel } from '@microwiseai/distkit-schema';
// Report 35 ③: skit CONSUMES glpkg's pure executor lib for the kit-tarball path
// (Phase-A coordinate + Phase-B fetch) instead of a proxy-first downloader + a
// `glpkg` binary shell-out. The generic directive is built from the SAME bundled
// distkit (no-skew, EXACT pins). See src/distkit/kit-executor.ts.
import { resolveGenericTarget, execFetchGeneric } from '@glpkg/cli';
import {
  buildKitDirective,
  createSkitAuthPort,
  resolveAmbientGitlabToken,
} from './distkit/kit-executor.js';
import { planNpmInstall } from './distkit/install-directive.js';
import {
  type DepsMode,
  type DepPlanEntry,
  type DeclaredDep,
  resolveDepsMode,
  planDeps,
  createGlobalVersionLookup,
  annotateNewerInRange,
  formatDepPlan,
  isRiskyChange,
  declineChange,
  needsInstall,
} from './utils/dep-plan.js';
import {
  resolveInheritedNpmAuth,
  formatNpmInstallError,
  formatHttpFailure,
  RegistryHttpError,
  isAuthDenied,
  IST_SESSION_TOKEN_ENV,
  redactUrl,
  redactSecrets,
  parseNpmHttpFailure,
} from './utils/npm-auth.js';
import {
  removeKitFiles,
  pathsOwnedByOthers,
  isMergedFile,
  readRegistry,
  registerInstalledKit,
  getInstalledKit,
  listInstalledKits,
  unregisterKit,
  expandPath,
  contractPath,
  type InstalledRegistry,
  type InstalledKit,
} from './utils/installed-registry.js';
import { installHooks } from './utils/hook-installer.js';
import {
  applyProfilePermissions,
  removeProfilePermissions,
  type AppliedProfileGrants,
} from './utils/profile-permissions.js';

/** A registry base must be an http(s) URL. Used for fail-soft validation. */
function isValidRegistryUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

/**
 * Resolve the registry/proxy base URL via the P1 generalization chain
 * (docs/p1-registry-generalization-design.md). Precedence, highest first:
 *   ① `IST_REGISTRY_URL` env  — the shared cross-tool override (installer).
 *   ② `SKIT_REGISTRY` env     — legacy alias (installer; preserves prior behavior).
 *   ③ `~/.config/skit/config.json` `registryUrl` — installer config file.
 *   ④ built-in `REGISTRY_PROXY_URL` — last-resort fallback (backward-compatible).
 *
 * Each layer is FAIL-SOFT: an empty/blank value is skipped, and a non-http(s)
 * value is skipped with a single warning (never throws, never a broken install)
 * — resolution falls through to the next layer. With no env and no config file,
 * this returns `REGISTRY_PROXY_URL` verbatim, so the zero-config microwiseai flow
 * is 100% unchanged. @internal Exported for testing
 */
export function getRegistryUrl(): string {
  const layers: Array<{ value: string | undefined; label: string }> = [
    { value: process.env.IST_REGISTRY_URL, label: 'IST_REGISTRY_URL env var' },
    { value: process.env.SKIT_REGISTRY, label: 'SKIT_REGISTRY env var' },
    { value: loadSkitConfig().registryUrl, label: `skit config (${getSkitConfigPath()})` },
  ];
  for (const { value, label } of layers) {
    if (value == null || value.trim() === '') continue;
    if (isValidRegistryUrl(value)) return value;
    console.warn(
      `⚠ ${label} registry URL '${value}' is not a valid http(s) URL — ignoring it and falling back.`
    );
  }
  return REGISTRY_PROXY_URL;
}

/** Built-in GitLab host fallback — last resort of getGitlabHost's chain (P2 #4). */
export const DEFAULT_GITLAB_HOST = 'gitlab.com';

/**
 * Normalize a GitLab host value to the BARE host glpkg expects (it parses hosts
 * via `new URL(endpoint).host` / passes them to `createDownloader`): strip any
 * `http(s)://` scheme and trailing slashes. `'https://gitlab.acme.com/'` →
 * `'gitlab.acme.com'`.
 */
function normalizeGitlabHost(value: string): string {
  return value.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

/**
 * Resolve the GitLab host via the P2 chain (installer axis), highest first:
 *   ① `IST_GITLAB_HOST` env  — shared cross-tool override.
 *   ② `~/.config/skit/config.json` `gitlabHost`.
 *   ③ built-in `DEFAULT_GITLAB_HOST` ('gitlab.com').
 *
 * FAIL-SOFT (P1 pattern): blank values are skipped; a value carrying a scheme is
 * accepted but normalized to the bare host WITH a warning (glpkg wants a bare
 * host); a value that normalizes to empty is skipped with a warning. With no env
 * and no config, returns 'gitlab.com' — backward-compatible.
 *
 * ⚠ P2 T1 STATUS: this resolver is CORRECT and tested, but its result is NOT yet
 * consumed end-to-end for the kit download — glpkg's `resolveGenericTarget`
 * derives the host from its own ConfigManager scope-mapping and exposes no host
 * override, and `@glpkg/cli` exports no ConfigManager for skit to synthesize one.
 * So on the gitlab-direct path the host is INERT until T2 (glpkg). @internal
 */
export function getGitlabHost(): string {
  const layers: Array<{ value: string | undefined; label: string }> = [
    { value: process.env.IST_GITLAB_HOST, label: 'IST_GITLAB_HOST env var' },
    { value: loadSkitConfig().gitlabHost, label: `skit config (${getSkitConfigPath()})` },
  ];
  for (const { value, label } of layers) {
    if (value == null || value.trim() === '') continue;
    const hadScheme = /^https?:\/\//i.test(value.trim());
    const host = normalizeGitlabHost(value);
    if (host === '') {
      console.warn(`⚠ ${label} gitlab host '${value}' is empty after normalization — ignoring it.`);
      continue;
    }
    if (hadScheme) {
      console.warn(
        `⚠ ${label} gitlab host '${value}' included a scheme — using the bare host '${host}'.`
      );
    }
    return host;
  }
  return DEFAULT_GITLAB_HOST;
}

/**
 * Resolve the effective GitLab group NAME via the P2 chain, highest first:
 *   ① manifest `registry[scope].group` — AUTHOR axis, per-scope (when available).
 *   ② `IST_GITLAB_GROUP` env — installer default.
 *   ③ `~/.config/skit/config.json` `gitlabGroup` — installer config default.
 *   ④ `undefined` — caller/glpkg falls back to its bundled-scope-map.
 *
 * Returns a NAME only (never a numeric id — id resolution is glpkg's job, T2).
 * `registry`/`scope` are optional because at kit-DOWNLOAD time the manifest is
 * not yet parsed (chicken-and-egg, cf. P1 §0), so the author layer only applies
 * where a manifest mapping is already in hand.
 *
 * ⚠ P2 T1 STATUS: INERT on the kit-download path for the same reason as
 * getGitlabHost — glpkg's Phase-A resolution does not accept a group override
 * from skit yet (T2). @internal
 */
export function getGitlabGroup(
  registry?: ScopeRegistryMapping,
  scope?: string
): string | undefined {
  if (scope && registry) {
    const authorGroup = registry[scope]?.group;
    if (authorGroup && authorGroup.trim() !== '') return authorGroup;
  }
  const envGroup = process.env.IST_GITLAB_GROUP;
  if (envGroup && envGroup.trim() !== '') return envGroup;
  const cfgGroup = loadSkitConfig().gitlabGroup;
  if (cfgGroup && cfgGroup.trim() !== '') return cfgGroup;
  return undefined;
}

/**
 * Get session ID (provided by snapshot)
 * skit does NOT know LICENSE_KEY - only SESSION_ID
 * @internal Exported for testing
 */
export function getSessionId(): string | undefined {
  return process.env.SKIT_SESSION_ID;
}

/**
 * Registry source selection (glpkg FROZEN contract `--source gitlab|proxy`).
 * - 'gitlab': install directly from the GitLab group registry (needs a token/PAT)
 * - 'proxy':  install via the registry-proxy (anonymous/Bearer; server-gated)
 */
export type InstallSource = 'gitlab' | 'proxy';

/**
 * Parse extra known scopes from the SKIT_REGISTRY_MAPPING env var (CSV).
 *
 * Env-override layer of the group-resolution chain (glpkg ADR §4B.6): lets a user
 * register additional scopes at runtime — routed to the bundled default group —
 * without a code change. Revived (was a stale test in C1) as the chosen home for
 * env-level scope overrides; the manifest `glpkg.groups` block (§4C) covers the
 * committed/per-project case.
 *
 * Rule: comma-split → trim each → drop empties.
 * @internal Exported for testing
 */
export function getScopesFromEnv(): string[] {
  const raw = process.env.SKIT_REGISTRY_MAPPING;
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// Re-export types for library consumers
export type {
  SkitManifest,
  SkitComponent,
  SkitCli,
  SkitComponents,
  InstallSummary,
  InstallResult,
} from './types/skit.js';

export type { InstalledKit, InstalledRegistry } from './utils/installed-registry.js';

// Global dependency planning (deps-control, 0.1.44).
export type { DepsMode, DepAction, DepWarning, DepPlanEntry } from './utils/dep-plan.js';
export {
  DEPS_MODES,
  DEFAULT_DEPS_MODE,
  parseDepsMode,
  formatDepPlan,
  decideDep,
  planDeps,
} from './utils/dep-plan.js';

// Re-export policy helpers (declared in the schema module) for consumers/tests.
export { POLICY_NAME_PATTERN, isValidPolicyName, readManifestPolicy };

const STAGING_BASE = join(tmpdir(), 'skit-staging');

/**
 * Legacy routing safety net ([B] de-risk, 2026-08-07) — ROUTING KEYS ONLY, the
 * owner group-id/name hardcode has been REMOVED (was `microwiseai`/110834981).
 *
 * These scopes are pre-registered to the proxy in the anonymous `.npmrc` so that
 * an un-migrated kit's transitive private-scope deps still resolve via the proxy
 * instead of 404ing on npmjs — this PRESERVES the public tokenless install flow
 * while real kits migrate to declaring their own scopes under `manifest.registry`.
 *
 * NOTE: this is a temporary safety net. Removing these keys entirely (which would
 * empty the routing set for un-migrated kits) is deferred to a SEPARATE change,
 * gated on kit `registry` migration. Group identity is NO LONGER derived here —
 * it now comes exclusively from the manifest `registry` chain (see
 * `resolveScopeGroup` / `resolveGroupInfo`).
 */
const LEGACY_ROUTING_SCOPES: readonly string[] = [
  '@ist',
  '@mwd-tools',
  '@mwd-deps',
  '@glpkg',
  '@microwiseai',
];

/** Public npmjs registry — pins npmjs-native scopes (see NPMJS_NATIVE_SCOPES). */
export const NPMJS_REGISTRY = 'https://registry.npmjs.org/';

/**
 * BUILT-IN npmjs-native scopes (default). Scopes whose packages live on public
 * npmjs, NOT the GitLab registry proxy — the proxy serves only GitLab-hosted
 * packages and blocks npm fallback, so these scopes 401 there. skit routes them
 * to npmjs regardless of a manifest's declared `source` (e.g. `@glpkg/cli` is
 * npmjs-native even though the bundled scope map lists `@glpkg` for GitLab group
 * resolution of other artifacts).
 *
 * This is the DEFAULT set; a third party extends it via `SKIT_NPMJS_SCOPES`
 * (see {@link getNpmjsNativeScopes}). Kept exported (and unchanged: `{@glpkg}`)
 * for backward compatibility.
 */
export const NPMJS_NATIVE_SCOPES = new Set<string>(['@glpkg']);

/**
 * Parse extra npmjs-native scopes from the `SKIT_NPMJS_SCOPES` env var (CSV).
 * Lets a third party declare their OWN npmjs-published scopes so they route to
 * public npmjs instead of 401ing on the proxy — without a code change. Each
 * entry is trimmed, emptied-dropped, and normalized to a leading `@`.
 * Rule mirrors {@link getScopesFromEnv}. @internal Exported for testing.
 */
export function getNpmjsScopesFromEnv(): string[] {
  const raw = process.env.SKIT_NPMJS_SCOPES;
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => (s.startsWith('@') ? s : `@${s}`));
}

/**
 * Effective npmjs-native scope set = built-in {@link NPMJS_NATIVE_SCOPES} ∪
 * `SKIT_NPMJS_SCOPES` env. Read fresh each call (env-driven, like
 * {@link getScopesFromEnv}). With no env set, equals the default — 100%
 * backward-compatible. @internal Exported for testing.
 */
export function getNpmjsNativeScopes(): Set<string> {
  return new Set<string>([...NPMJS_NATIVE_SCOPES, ...getNpmjsScopesFromEnv()]);
}

/**
 * Whether a scope's packages resolve from public npmjs rather than the proxy.
 * Honors both the built-in defaults and the `SKIT_NPMJS_SCOPES` env extension.
 */
export function isNpmjsNativeScope(scope: string | undefined): boolean {
  return !!scope && getNpmjsNativeScopes().has(scope);
}

/**
 * Resolve a scope to its GitLab group. ([B] de-risk, 2026-08-07) The owner
 * group-id/name hardcode has been REMOVED — group identity now comes ONLY from
 * the manifest `registry` chain (`registry[scope].group`), keeping this a
 * gitlab-direct / index-publish concern and out of the anonymous install path.
 *
 * `groupId` is best-effort 0 (the manifest carries the group NAME, not the
 * numeric id); index/publish callers already treat a 0 id as "unknown".
 * Version enumeration does not use this (it goes through the proxy F1 endpoint,
 * which routes scope→group server-side). Returns undefined when the scope has no
 * declared group. @internal Exported for testing
 */
export function resolveScopeGroup(
  scope: string,
  registry?: ScopeRegistryMapping | Record<string, { group?: string }>
): { name: string; id: number } | undefined {
  const group = registry?.[scope]?.group;
  return group ? { name: group, id: 0 } : undefined;
}

/**
 * Find the declared GitLab group for a package from a group-keyed mapping
 * (skit.json `glpkg.groups`, §4C). Returns the group name or undefined.
 * @internal Exported for testing
 */
export function findDeclaredGroup(
  groups: Record<string, string[]> | undefined,
  packageName: string
): string | undefined {
  if (!groups) return undefined;
  for (const [group, pkgs] of Object.entries(groups)) {
    if (Array.isArray(pkgs) && pkgs.includes(packageName)) return group;
  }
  return undefined;
}

/**
 * Build the glpkg command for a generic (kit tarball) download.
 *
 * ★ No hardcoded `--group`: by default group resolution is delegated to glpkg's
 * discovery chain (manifest > persisted > server > bundled map). `--group` is
 * added ONLY as an explicit override; `--source` selects gitlab|proxy when given.
 * @internal Exported for testing
 */
export function buildGenericDownloadCommand(opts: {
  pkgSpec: string;
  stagingDir: string;
  group?: string;
  source?: InstallSource;
}): string {
  const parts = ['glpkg', 'install', opts.pkgSpec, '--generic'];
  if (opts.group) parts.push('--group', opts.group);
  if (opts.source) parts.push('--source', opts.source);
  parts.push('-o', `"${opts.stagingDir}"`);
  return parts.join(' ');
}

/**
 * Build the glpkg command to install an npm dependency / CLI tool globally.
 *
 * ★ `-g` stays `--global` (unchanged). The default is `--source proxy` (restored
 * 0.1.32 default, 0.1.43-dev.1): `--source gitlab` needs a glpkg scope mapping,
 * which an anonymous install on a clean machine lacks ("No scope mapping found").
 * Pass `--source gitlab` explicitly for the token-direct path. NOTE: this is the
 * CLI/dep sub-step only; npm dependencies route via {@link installNpmDeps}.
 * @internal Exported for testing
 */
export function buildGlobalInstallCommand(
  pkgSpec: string,
  source: InstallSource = 'proxy'
): string {
  return `glpkg install -g ${pkgSpec} --source ${source}`;
}

/**
 * Version metadata returned by the proxy anonymous version-enumeration endpoint
 * (F1 contract, registry-proxy/docs/group-source-install/F1-version-endpoint-contract.md).
 */
export interface VersionMetadata {
  name: string;
  /** all versions, semver DESC, deduped */
  versions: string[];
  /** highest STABLE version (npm dist-tag semantics) */
  latest: string;
  /** echoed when ?range= was supplied */
  range?: string;
  /** false => resolve client-side from `versions` */
  rangeSupported?: boolean;
  /** highest version satisfying range, or null */
  resolved?: string | null;
}

/**
 * Build the ordered list of version-endpoint candidate URLs to try.
 *
 * Two paths exist on purpose (dual-path resilience):
 *   1. DEPLOYED path — `/generic/{registryFormatName}/versions` — what the
 *      registry-proxy actually serves TODAY (the `/@scope/pkg` shape returns 400).
 *   2. CONTRACT path — `/@{scope}/{pkg}/versions` — what the F1 contract doc
 *      declares as canonical.
 * We try the deployed path first (works now) and fall back to the contract path
 * on 400/404. This survives a future reconciliation either way — whichever path
 * the proxy ends up honoring, skit keeps resolving versions without a re-release.
 */
function versionEndpointCandidates(packageName: string, range?: string): string[] {
  const base = getRegistryUrl();
  const registryName = toRegistryFormat(packageName);
  const query = range ? `?range=${encodeURIComponent(range)}` : '';
  return [
    `${base}/generic/${registryName}/versions${query}`, // deployed (today)
    `${base}/${packageName}/versions${query}`, // F1 contract (canonical)
  ];
}

/**
 * Fetch version metadata from the proxy version-enumeration endpoint (anonymous).
 *
 * Tries the candidate URLs in order (see `versionEndpointCandidates` for why two
 * exist) and returns the first valid 200 `VersionMetadata` body. A 400/404 on one
 * candidate is treated as "wrong shape / not here" and falls through to the next;
 * a network/reach error is surfaced as an error (NOT "no versions").
 *
 * Replaces the former direct GitLab Packages API call (which needed a glpkg
 * token) — version listing is non-sensitive and the proxy serves it anonymously,
 * enabling token-less `latest`/range resolution.
 * @internal Exported for testing
 */
export async function fetchVersionMetadata(
  packageName: string,
  range?: string
): Promise<VersionMetadata> {
  // ★ Task-5 / ADR 0003 (ecosystem-neutral identity): version resolution keys on
  // the package NAME, not on an npm scope. `scope` is an npm-only projection —
  // pypi / unscoped-npm packages carry none. The endpoint candidates
  // (`versionEndpointCandidates`) already work for a bare name (`toRegistryFormat`
  // strips the scope), so an unscoped/pypi name flows straight through and the
  // registry decides (a genuine miss surfaces as 404 → "no versions found"
  // below). We only fail loud on an empty/blank name — never on "no scope".
  if (packageName.trim().length === 0) {
    throw new Error(`Cannot resolve versions: package name is empty`);
  }

  const candidates = versionEndpointCandidates(packageName, range);
  let lastStatus = 0;
  let lastStatusText = '';

  for (let i = 0; i < candidates.length; i++) {
    const url = candidates[i];
    const isLast = i === candidates.length - 1;

    let response: Response;
    try {
      response = await fetch(url);
    } catch (error) {
      // Connectivity failure — surface it, never silently treat as "no versions".
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to reach version endpoint for '${packageName}': ${message}`);
    }

    // 400 (wrong path shape) / 404 (not served here) → try the next candidate.
    if (response.status === 400 || response.status === 404) {
      lastStatus = response.status;
      lastStatusText = response.statusText;
      if (!isLast) continue;
      if (response.status === 404) {
        throw new Error(`No versions found for package '${packageName}'`);
      }
    }

    if (!response.ok) {
      lastStatus = response.status;
      lastStatusText = response.statusText;
      if (!isLast) continue;
      throw new RegistryHttpError(
        `Failed to resolve versions for '${packageName}': ` +
          formatHttpFailure(response.status, url, { statusText: response.statusText, method: 'GET' }),
        response.status,
        url
      );
    }

    const data = (await response.json()) as VersionMetadata;
    if (!data || !Array.isArray(data.versions)) {
      throw new Error(`Malformed version metadata for '${packageName}'`);
    }
    return data;
  }

  // Exhausted all candidates without a usable response.
  throw new Error(
    `Failed to resolve versions for '${packageName}': ${lastStatus} ${lastStatusText}`.trim()
  );
}

/**
 * Resolve the latest (highest stable) version of a package via the F1 endpoint.
 * @internal Exported for testing
 */
export async function resolveLatestVersion(packageName: string): Promise<string> {
  const meta = await fetchVersionMetadata(packageName);
  // The client decides from the full `versions` list (stable-only policy); the
  // server's `latest` field is not trusted to be stable.
  return selectStableVersion(meta.versions, packageName);
}

/** Highest non-prerelease semver in `versions` (input order not trusted), or null. */
function highestStable(versions: string[]): string | null {
  const stable = versions
    .filter((v) => semver.valid(v) !== null && semver.prerelease(v) === null)
    .sort(semver.rcompare);
  return stable[0] ?? null;
}

/**
 * Version selection for an UNSPECIFIED / `latest` request: the highest STABLE
 * (non-prerelease) version. Prereleases are only ever installed when requested
 * exactly (`pkg@0.11.0-dev.5`). When no stable version exists this throws a
 * clear error listing the available prereleases instead of silently picking one.
 * (skit-local policy — distkit's version-selection is NOT pulled in, ADR 0001 D0.)
 * @internal Exported for testing
 */
export function selectStableVersion(versions: string[], packageName: string): string {
  const stable = highestStable(versions);
  if (stable) return stable;
  const pre = versions.filter((v) => semver.valid(v) !== null).sort(semver.rcompare);
  if (pre.length === 0) {
    throw new Error(`No versions found for package '${packageName}'`);
  }
  const shown = pre.slice(0, 10).join(', ') + (pre.length > 10 ? `, … (${pre.length} total)` : '');
  throw new Error(
    `No stable version of '${packageName}' is published; only prereleases exist: ${shown}. ` +
      `Install one explicitly, e.g. 'skit install ${packageName}@${pre[0]}'.`
  );
}

/**
 * Resolve a requested version string (latest | exact | range) to a concrete
 * version via the F1 endpoint. Uses the server's range resolution when supported
 * (`rangeSupported`), otherwise falls back to client-side semver against the
 * returned `versions` list — per the F1 contract's recommended client behavior.
 * @internal Exported for testing
 */
export async function resolveRequestedVersion(
  packageName: string,
  requested: string
): Promise<string> {
  const type = classifyVersion(requested);

  if (type === 'exact') {
    return requested;
  }

  if (type === 'latest') {
    return resolveLatestVersion(packageName);
  }

  // range: ask the server to resolve it; fall back to client-side semver.
  const meta = await fetchVersionMetadata(packageName, requested);
  if (meta.rangeSupported && meta.resolved) {
    return meta.resolved;
  }
  const resolved = resolveVersion(meta.versions, requested);
  if (!resolved) {
    throw new Error(`No version matching '${requested}' found for package '${packageName}'`);
  }
  return resolved;
}

/**
 * Install options for programmatic use
 */
export interface InstallSkitOptions {
  /** Working directory (defaults to cwd) */
  cwd?: string;
  /**
   * Don't actually install, just return what would be installed. A remote /
   * .tgz kit IS fetched into staging (then removed) so its manifest and
   * dependency plan (`result.depPlan`) can be computed.
   */
  dryRun?: boolean;
  /**
   * Global dependency mode for `dependencies.npm` AND `components.clis`:
   * - 'satisfied' (default): keep an installed version that satisfies the
   *   declared range (D2: a prerelease satisfies only a range naming it); never
   *   downgrade one above the range; install missing/below-range.
   * - 'missing': keep ANY installed version; install only absent deps.
   * - 'all': reinstall every dep unconditionally (behavior of <=0.1.43).
   * - 'none': install no global deps.
   */
  deps?: DepsMode;
  /** Dependency names to exclude regardless of mode (npm name or CLI name). */
  skipDeps?: string[];
  /**
   * Skip dependency installation.
   * @deprecated alias for `deps: 'none'` (an explicit `deps` wins).
   */
  skipDependencies?: boolean;
  /**
   * Asked once per risky `change` (downgrade / prerelease→stable). Return false
   * to keep the installed version (the entry becomes `skip`). When omitted the
   * change proceeds (warn only) — the CLI wires a TTY y/N prompt here.
   */
  confirmChange?: (entry: DepPlanEntry) => boolean | Promise<boolean>;
  /**
   * Receives the dependency plan (before anything is installed). When omitted
   * the formatted plan lines go to `onProgress`.
   */
  onDepPlan?: (plan: DepPlanEntry[], mode: DepsMode) => void;
  /**
   * Annotate `keep` entries with a newer in-range registry version (network).
   * Only honored with `dryRun`. Default false.
   */
  checkNewerInRange?: boolean;
  /** @internal Installed-version lookup override (tests); defaults to `npm root -g` + fs. */
  installedVersionLookup?: (name: string) => string | undefined;
  /**
   * Explicit GitLab group override (group-resolution chain step 1). Normally
   * omitted so glpkg's discovery chain resolves + persists the group.
   */
  group?: string;
  /**
   * Registry source: 'gitlab' (direct) or 'proxy' (registry-proxy). When unset,
   * the kit download keeps its session-based routing and dep/CLI installs default
   * to 'proxy' (D2 gap closure).
   */
  source?: InstallSource;
  /** Progress callback for status updates */
  onProgress?: (message: string) => void;
}

/**
 * Download options for programmatic use
 */
export interface DownloadSkitOptions {
  /** Output directory for downloaded package */
  outputDir?: string;
  /** Progress callback */
  onProgress?: (message: string) => void;
}

/**
 * Install result for programmatic use
 */
export interface InstallSkitResult {
  success: boolean;
  packageName: string;
  version: string;
  summary?: InstallSummary;
  manifest?: SkitManifest;
  /** Global dependency plan actually applied (or that would be, under dryRun). */
  depPlan?: DepPlanEntry[];
  /** Effective `--deps` mode. */
  depsMode?: DepsMode;
  error?: string;
}

/**
 * Download result
 */
export interface DownloadSkitResult {
  success: boolean;
  packageName: string;
  outputPath: string;
  error?: string;
}

/**
 * Check if package is a local path (file or directory)
 */
function isLocalPath(packageName: string): boolean {
  return (
    packageName === '.' ||
    packageName.startsWith('/') ||
    packageName.startsWith('./') ||
    packageName.startsWith('../') ||
    packageName.endsWith('.tgz')
  );
}

/**
 * Check if path is a directory with skit.json
 */
async function isLocalDirectory(packagePath: string): Promise<boolean> {
  const absolutePath = resolve(packagePath);
  try {
    const stats = await stat(absolutePath);
    if (!stats.isDirectory()) return false;
    await access(join(absolutePath, 'skit.json'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Parse package spec into name and version
 * @example parsePackageSpec('@ist/devtools-kit@1.0.0') => { name: '@ist/devtools-kit', version: '1.0.0' }
 * @example parsePackageSpec('@ist/devtools-kit') => { name: '@ist/devtools-kit', version: 'latest' }
 */
export function parsePackageSpec(packageSpec: string): { name: string; version: string } {
  // Handle scoped packages: @scope/name@version
  const atIndex = packageSpec.lastIndexOf('@');
  if (atIndex > 0) {
    return {
      name: packageSpec.slice(0, atIndex),
      version: packageSpec.slice(atIndex + 1),
    };
  }
  return { name: packageSpec, version: 'latest' };
}

/**
 * Classify a version string as 'latest', 'exact', or 'range'.
 * @example classifyVersion('latest') => 'latest'
 * @example classifyVersion('1.0.0') => 'exact'
 * @example classifyVersion('^1.0.0') => 'range'
 */
export function classifyVersion(version: string): 'latest' | 'exact' | 'range' {
  if (version === 'latest') return 'latest';

  // Exact: a clean semver like 1.0.0, 0.9.0, 2.1.3-beta.1
  if (/^\d+\.\d+\.\d+(-[a-zA-Z0-9.]+)?$/.test(version)) return 'exact';

  // Everything else is a range: ^1.0.0, ~1.0.0, 1.x, >=1.0.0, etc.
  return 'range';
}

/**
 * Resolve a version string against a list of available versions (sorted descending).
 * - 'latest' → highest STABLE version (prerelease only if no stable exists);
 *   input order is not trusted (sorted with semver.rcompare)
 * - exact → returns if available, else null
 * - range → uses semver.maxSatisfying
 */
export function resolveVersion(versions: string[], range: string): string | null {
  if (versions.length === 0) return null;
  if (!range) return null;

  if (range === 'latest') {
    // Highest STABLE only (npm dist-tag semantics). A prerelease is NEVER chosen
    // implicitly — it must be requested exactly. See selectStableVersion.
    return highestStable(versions);
  }

  const classified = classifyVersion(range);

  if (classified === 'exact') {
    return versions.includes(range) ? range : null;
  }

  // Range: use semver to find max satisfying version
  return semver.maxSatisfying(versions, range);
}

/**
 * Determine what version string to record in skit.json dependencies.
 * - If requestedRange is a range (^, ~, x, >=), preserve it as-is
 * - Otherwise (exact or no range), use caret prefix (npm default behavior)
 */
export function toDependencyRecord(resolvedVersion: string, requestedRange?: string): string {
  if (requestedRange && classifyVersion(requestedRange) === 'range') {
    // Preserve the original range as-is
    return requestedRange;
  }
  // Default: caret prefix (npm default behavior)
  return `^${resolvedVersion}`;
}

/**
 * Convert package name to registry-proxy format
 * @example toRegistryFormat('@ist/devtools-kit') => 'ist__devtools-kit'
 */
export function toRegistryFormat(packageName: string): string {
  // @ist/flowlog-kit -> ist__flowlog-kit (remove @, replace / with __)
  return packageName.replace(/^@/, '').replace(/\//g, '__');
}

/**
 * Generate tarball filename from package name and version
 * @example getTarballFilename('@ist/devtools-kit', '1.0.0') => 'ist__devtools-kit-1.0.0.tar.gz'
 */
export function getTarballFilename(packageName: string, version: string): string {
  const registryName = toRegistryFormat(packageName);
  return `${registryName}-${version}.tar.gz`;
}

/**
 * Extract .tgz file to staging directory using tar package
 */
async function extractTarball(tarballPath: string, stagingDir: string): Promise<void> {
  await mkdir(stagingDir, { recursive: true });

  try {
    await tar.extract({
      file: tarballPath,
      cwd: stagingDir,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to extract tarball: ${message}`);
  }
}

/**
 * Extract local .tgz file to staging directory
 */
async function extractLocalPackage(filePath: string, stagingDir: string): Promise<void> {
  const absolutePath = resolve(filePath);

  try {
    await stat(absolutePath);
  } catch {
    throw new Error(`Local file not found: ${absolutePath}`);
  }

  await extractTarball(absolutePath, stagingDir);
}

/**
 * Outcome of a registry-proxy tarball fetch (TIER 1 of the download chain).
 * - 'ok':     tarball fetched and extracted successfully.
 * - 'denied': proxy returned 401/403 — the package is private and the caller
 *             is not authorized anonymously (fall back to the owner glpkg path).
 * Any other failure (network error, unexpected non-2xx) throws instead.
 */
export type ProxyDownloadOutcome = 'ok' | 'denied' | ProxyDenied;

/** A 401/403 from the proxy, with the real status + (credential-free) URL. */
export interface ProxyDenied {
  outcome: 'denied';
  status: number;
  url: string;
}

/** Opt-in flag: also send `Authorization: Bearer $IST_SESSION_TOKEN` on proxy tarball GETs. */
export const SKIT_TARBALL_BEARER_ENV = 'SKIT_TARBALL_BEARER';

/**
 * Headers for a registry-proxy tarball GET.
 *   - `X-Session-Id` when a sessionId is present (unchanged legacy behavior).
 *   - `Authorization: Bearer <IST_SESSION_TOKEN>` ONLY when
 *     `SKIT_TARBALL_BEARER=1` AND `IST_SESSION_TOKEN` is non-empty. Default OFF:
 *     with the flag unset the headers are byte-identical to before.
 * The token value is never logged.
 * @internal Exported for testing
 */
export function buildProxyTarballHeaders(
  sessionId?: string,
  env: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (sessionId) {
    headers['X-Session-Id'] = sessionId;
  }
  const token = env[IST_SESSION_TOKEN_ENV] ?? '';
  if (env[SKIT_TARBALL_BEARER_ENV] === '1' && token !== '') {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

/**
 * TIER 1 — fetch a kit tarball from the registry-proxy.
 *
 * The proxy is the PUBLIC access layer for these packages, so a single call
 * covers both anonymous (public) and session-authenticated access:
 *   - If `sessionId` is provided, send `X-Session-Id`.
 *   - If absent, send NO auth header (anonymous) — returns 200 for public kits.
 *
 * Denial semantics: ONLY 401/403 counts as 'denied' (private package / caller
 * not entitled). A network error is NOT a denial and is surfaced as-is, so we
 * never misreport connectivity issues as "private".
 * @internal Exported for testing
 */
export async function downloadTarballViaProxy(
  name: string,
  version: string,
  stagingDir: string,
  sessionId?: string
): Promise<ProxyDownloadOutcome> {
  const registryUrl = getRegistryUrl();
  const registryName = toRegistryFormat(name);
  const filename = getTarballFilename(name, version);
  const downloadUrl = `${registryUrl}/generic/${registryName}/${version}/${filename}`;

  const headers = buildProxyTarballHeaders(sessionId);

  let response: Response;
  try {
    response = await fetch(downloadUrl, { headers });
  } catch (error) {
    // Connectivity failure — explicitly NOT a private-package signal.
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to reach registry proxy for '${name}@${version}': ${message}`);
  }

  // Private package / caller not entitled → report the real status + URL.
  if (response.status === 401 || response.status === 403) {
    return { outcome: 'denied', status: response.status, url: downloadUrl };
  }
  if (!response.ok) {
    throw new Error(
      `Failed to download package '${name}@${version}': ` +
        formatHttpFailure(response.status, downloadUrl, {
          statusText: response.statusText,
          method: 'GET',
        })
    );
  }
  if (!response.body) {
    throw new Error('Response body is empty');
  }

  await mkdir(stagingDir, { recursive: true });
  const tarballPath = join(stagingDir, filename);

  const fileStream = createWriteStream(tarballPath);
  await pipeline(Readable.fromWeb(response.body), fileStream);

  await extractTarball(tarballPath, stagingDir);
  await rm(tarballPath, { force: true });

  return 'ok';
}

/**
 * Injectable seams for {@link downloadKitViaExecutor} — the glpkg executor lib
 * calls (Phase-A resolve, Phase-B fetch) + the proxy fetch. Defaults are the real
 * implementations; tests override them for hermetic (no-network) coverage.
 */
export interface KitDownloadDeps {
  resolveTarget?: typeof resolveGenericTarget;
  execFetch?: typeof execFetchGeneric;
  downloadViaProxy?: typeof downloadTarballViaProxy;
  /** Proxy version resolution (latest/range → exact); default resolveRequestedVersion. */
  resolveVersion?: typeof resolveRequestedVersion;
  /**
   * gitlab-direct version enumeration (ALL pages) for latest/range requests;
   * default {@link listGitlabKitVersions}.
   */
  listGitlabVersions?: typeof listGitlabKitVersions;
}

/**
 * GitLab packages-list query rules (skit-wide; every direct list read uses them):
 *  - `order_by=created_at&sort=desc&per_page=100` — GitLab's default order is
 *    created_at ASC (oldest first), and `order_by=version` is a STRING sort
 *    (0.9.0 > 0.10.0), so it must never be used.
 *  - read the next page ONLY when the response carries a non-empty `x-next-page`.
 * @internal Exported for testing
 */
export const GITLAB_PACKAGES_LIST_QUERY = 'order_by=created_at&sort=desc&per_page=100';

/** True when a GitLab list response says another page follows (non-empty `x-next-page`). */
export function hasGitlabNextPage(res: Response): boolean {
  return (res.headers?.get?.('x-next-page') ?? '').trim() !== '';
}

/**
 * List the published versions of a generic kit package on GitLab.
 *
 * Why skit lists itself: glpkg's Phase-A (`resolveGenericTarget`) maps `latest`
 * to `versions[0]` of only the FIRST page (20) of the group package listing —
 * for a kit with >20 versions that is an old prerelease. skit therefore resolves
 * latest/range to an EXACT version first and only hands glpkg exact versions.
 * The project coordinate (projectId/host) still comes from glpkg's discovery.
 *
 * - no `opts.version`: every page (newest first, {@link GITLAB_PACKAGES_LIST_QUERY}).
 * - `opts.version` (exact lookup): ONE request with `&package_version=<v>`; the
 *   result is `[v]` when published, `[]` otherwise.
 * @internal Exported for testing
 */
export async function listGitlabKitVersions(
  target: { host?: string; projectId?: number | string; packageName?: string; scope: string; name: string },
  token: string | null,
  fetchImpl: typeof fetch = fetch,
  opts: { version?: string } = {}
): Promise<string[]> {
  if (!target.host || target.projectId === undefined) {
    throw new Error(`Cannot list versions for '${target.scope}/${target.name}': no GitLab project coordinate`);
  }
  const sanitized = toRegistryFormat(target.packageName ?? `${target.scope}/${target.name}`);
  const headers: Record<string, string> = token ? { 'PRIVATE-TOKEN': token } : {};
  const base =
    `https://${target.host}/api/v4/projects/${encodeURIComponent(String(target.projectId))}/packages` +
    `?package_type=generic&package_name=${encodeURIComponent(sanitized)}`;
  const versions = new Set<string>();
  // Exact lookup: a single filtered request. Otherwise page while x-next-page is set.
  const exactFilter = opts.version ? `&package_version=${encodeURIComponent(opts.version)}` : '';
  for (let page = 1; page <= 100; page++) {
    const url = `${base}&${GITLAB_PACKAGES_LIST_QUERY}${exactFilter}&page=${page}`;
    const res = await fetchImpl(url, { headers });
    if (!res.ok) {
      throw new RegistryHttpError(
        `Failed to list versions for '${target.scope}/${target.name}': ` +
          formatHttpFailure(res.status, url, { statusText: res.statusText, method: 'GET' }),
        res.status,
        url
      );
    }
    const rows = (await res.json()) as Array<{ name?: string; version?: string }>;
    // package_name is a fuzzy filter on GitLab — keep exact-name rows only.
    for (const r of rows) {
      if (r.name !== sanitized || !r.version) continue;
      if (opts.version && r.version !== opts.version) continue;
      versions.add(r.version);
    }
    if (opts.version || !hasGitlabNextPage(res)) break;
  }
  return [...versions];
}

/**
 * Download + unpack a kit tarball into `stagingDir`.
 *
 * SOURCE SELECTION (0.1.43-dev.1 — restores the pre-0.1.36 proxy-first chain;
 * owner-decision-2026-09-28-proxy-snapshot-driven: distributed snapshot installs
 * go through the proxy, which judges access against the snapshot):
 *   - source UNSET (default): registry-proxy FIRST (anonymous, or session-authed
 *     via SKIT_SESSION_ID). Only a 401/403 from the proxy (version lookup or
 *     tarball) falls back to gitlab-direct, and the fallback is reported via
 *     `onProgress`. Any other proxy failure (404, 5xx, network) fails loud with
 *     the real status + URL — NO fallback. If the gitlab fallback also fails,
 *     BOTH causes are in the error.
 *   - `--source proxy`: proxy only (R6), no fallback.
 *   - `--source gitlab`: gitlab-direct only (distkit `gitlab-registry` generic
 *     directive → glpkg Phase-A coordinate → `execFetchGeneric`), no fallback.
 *
 * Why not gitlab-first by default: gitlab-direct needs a glpkg scope mapping, so
 * an anonymous install on a clean machine failed with "No scope mapping found
 * for @ist" (0.1.36–0.1.43-dev.0 regression).
 *
 * FAIL-LOUD (report 34 §4): every path ends in a `skit.json` presence check
 * ({@link assertKitManifestPresent}), so a 401/empty download never masquerades
 * downstream as "skit.json not found".
 */
export async function downloadKitViaExecutor(
  packageSpec: string,
  stagingDir: string,
  opts: {
    group?: string;
    source?: InstallSource;
    token?: string | null;
    onProgress?: (message: string) => void;
  } = {},
  deps: KitDownloadDeps = {}
): Promise<'gitlab' | 'proxy'> {
  // TEMP(D5): the route actually used is returned so npm deps can follow it.
  let route: 'gitlab' | 'proxy' = 'proxy';
  const downloadViaProxy = deps.downloadViaProxy ?? downloadTarballViaProxy;
  const resolveVersion = deps.resolveVersion ?? resolveRequestedVersion;
  const { name, version: requestedVersion } = parsePackageSpec(packageSpec);

  if (opts.source === 'gitlab') {
    route = 'gitlab';
    await downloadKitViaGitlab(name, requestedVersion, stagingDir, opts, deps);
  } else {
    // Proxy attempt (explicit proxy, or the default proxy-first chain).
    let denied: { detail: string; version: string } | null = null;
    let version = requestedVersion;
    try {
      version = await resolveVersion(name, requestedVersion);
      const outcome = await downloadViaProxy(name, version, stagingDir, getSessionId());
      if (outcome === 'denied' || (typeof outcome === 'object' && outcome.outcome === 'denied')) {
        denied = {
          version,
          detail:
            typeof outcome === 'object'
              ? formatHttpFailure(outcome.status, outcome.url, { method: 'GET' })
              : 'HTTP 401/403',
        };
      }
    } catch (error) {
      // Only an auth/entitlement denial on version lookup is fallback-eligible.
      if (!isAuthDenied(error)) throw error;
      denied = { version: requestedVersion, detail: error.message };
    }

    if (denied) {
      const proxyCause = `registry proxy returned ${denied.detail}`;
      if (opts.source === 'proxy') {
        throw new Error(
          `Kit '${name}@${denied.version}' is private — ${proxyCause}. ` +
            `Reinstall with '--source gitlab' and a GitLab token (GITLAB_TOKEN env or glpkg config).`
        );
      }
      opts.onProgress?.(
        `Registry proxy denied '${name}@${denied.version}' (${denied.detail}) — falling back to GitLab direct...`
      );
      route = 'gitlab';
      try {
        await downloadKitViaGitlab(name, denied.version, stagingDir, opts, deps);
      } catch (error) {
        const gitlabCause = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Kit '${name}@${denied.version}' could not be downloaded.\n` +
            `  1) proxy: ${proxyCause}\n` +
            `  2) gitlab fallback: ${gitlabCause}`
        );
      }
    }
  }

  // S4 (report 34 §4): guard against the "skit.json not found" misreport — a
  // download that produced no manifest is surfaced HERE as a download/access
  // failure, before parseSkitManifest can mislabel it a manifest problem.
  await assertKitManifestPresent(stagingDir, name);
  return route;
}

/**
 * gitlab-direct kit download: distkit directive → glpkg Phase-A → execFetchGeneric.
 */
async function downloadKitViaGitlab(
  name: string,
  requestedVersion: string,
  stagingDir: string,
  opts: { group?: string; token?: string | null },
  deps: KitDownloadDeps
): Promise<void> {
  const resolveTarget = deps.resolveTarget ?? resolveGenericTarget;
  const execFetch = deps.execFetch ?? execFetchGeneric;
  const scope = scopeOf(name);
  if (!scope) {
    throw new Error(
      `Kit '${name}' is unscoped; gitlab-direct install needs a scoped name ` +
        `(@scope/name). Use '--source proxy' for an unscoped public kit.`
    );
  }
  const unscopedName = name.slice(scope.length + 1);
  const authPort = createSkitAuthPort(opts.token);
  // Phase A: coordinate resolution (group discovery + version/filename). The
  // ambient PAT is used for discovery (null ⇒ anonymous; a public kit resolves
  // fine). glpkg resolves 'latest' + exact; a non-resolvable range fails loud.
  const discoveryToken = await authPort.resolveToken({
    tokenRequirement: 'gitlab-pat',
    ecosystem: 'generic',
  });
  // P2 S1 (LIVE): installer/author host+group injection into Phase-A discovery
  // (@glpkg/cli ≥0.14.4 `resolveGenericTarget` accepts optional host/group).
  // Passed ONLY when EXPLICITLY configured — a bare built-in 'gitlab.com' host
  // and an unresolved group are omitted, so the zero-config path hits glpkg's
  // UNCHANGED scope-mapping / bundled-scope-map (microwiseai byte-identical,
  // no extra group-lookup hop). When injected, glpkg resolves the group NAME→id
  // on the given host (§H-a half-broken override avoided: Phase-A regenerates
  // the whole coordinate, not just target.host). Manifest isn't parsed at
  // download time (cf. P1 §0) → the group author-layer is env/config/--group here.
  const configuredHost = getGitlabHost();
  const preferredHost = configuredHost !== DEFAULT_GITLAB_HOST ? configuredHost : undefined;
  const preferredGroup = getGitlabGroup(undefined, scope) ?? opts.group;
  const spec = (version: string) => ({
    scope,
    name: unscopedName,
    version,
    ...(preferredHost ? { host: preferredHost } : {}),
    ...(preferredGroup ? { group: preferredGroup } : {}),
  });
  // Stable-only selection: glpkg is only ever handed an EXACT version. For
  // latest/range, discover the project coordinate via glpkg, list ALL versions
  // (every page) and pick here (see listGitlabKitVersions for why).
  let exactVersion = requestedVersion;
  if (classifyVersion(requestedVersion) !== 'exact') {
    const listVersions = deps.listGitlabVersions ?? listGitlabKitVersions;
    const probe = await resolveTarget(spec('latest'), discoveryToken);
    const versions = await listVersions(probe, discoveryToken);
    if (requestedVersion === 'latest') {
      exactVersion = selectStableVersion(versions, name);
    } else {
      const resolved = resolveVersion(versions, requestedVersion);
      if (!resolved) {
        throw new Error(`No version matching '${requestedVersion}' found for package '${name}'`);
      }
      exactVersion = resolved;
    }
  }
  const target = await resolveTarget(spec(exactVersion), discoveryToken);
  // Phase B: fetch + unpack. Directive built from the SAME distkit (no-skew).
  const directive = buildKitDirective('gitlab');
  await execFetch(directive, target, { outputDir: stagingDir }, authPort);
}

/**
 * Fail loud if a kit download produced no `skit.json` at the staging root — the
 * download/auth failed or delivered an empty/invalid artifact. Prevents the class
 * of bug (report 34 §4) where an exit-0-but-empty fetch surfaced later as the
 * misleading "skit.json not found in <dir>".
 */
async function assertKitManifestPresent(stagingDir: string, name: string): Promise<void> {
  try {
    await access(join(stagingDir, 'skit.json'));
  } catch {
    throw new Error(
      `Kit '${name}' download produced no skit.json — the download failed, was ` +
        `denied (401/403), or delivered an empty/invalid artifact. (This is a ` +
        `download/access failure, not a manifest problem.)`
    );
  }
}

/**
 * Clean up staging directory
 */
async function cleanupStaging(stagingDir: string): Promise<void> {
  try {
    await rm(stagingDir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors
  }
}


/**
 * Normalize a `dependencies.npm` value to its object form. A bare version string
 * (and an object without an explicit `source`) defaults to `source: 'gitlab'`
 * — gitlab-direct, anonymous-tolerant (public token-free; private uses the
 * ambient PAT). A scope without a declared `registry[scope].url` degrades to the
 * proxy anonymous path at install time (see {@link installNpmDeps}), so this
 * default never regresses a token-less public install. @internal Exported for testing
 */
export function normalizeNpmDependency(
  value: string | NpmDependencySpec
): { version: string; source: NpmDependencySource } {
  if (typeof value === 'string') {
    return { version: value, source: 'gitlab' };
  }
  return { version: value.version, source: value.source ?? 'gitlab' };
}

/**
 * Build a global `npm install` command for one or more `name@version` specs.
 * `latest` (or a missing version) is passed as the bare package name so npm
 * resolves the dist-tag. @internal Exported for testing
 */
export function buildNpmInstallCommand(specs: string[]): string {
  return `npm install -g ${specs.join(' ')}`;
}

/** Convert a normalized dep entry to an npm install spec (`name@version`). */
function toNpmSpec(name: string, version: string): string {
  return !version || version === 'latest' ? name : `${name}@${version}`;
}

/**
 * Extract the scope (e.g. `@ist`) from a scoped package name, or undefined for
 * an unscoped name. @internal Exported for testing
 */
export function scopeOf(packageName: string): string | undefined {
  const match = /^(@[^/]+)\//.exec(packageName);
  return match ? match[1] : undefined;
}

/**
 * Compute the scope set to pre-register in the anonymous proxy `.npmrc` (the
 * public tokenless install flow). ([B] de-risk, 2026-08-07) The set is now
 * PARAMETERIZED / DERIVED rather than read off a hardcoded owner-group map — a
 * union of, in order of intent:
 *   1. `registryScopes` — scopes DECLARED in the installing manifest's `registry`
 *      block (the migration target: authors declare their own scopes here);
 *   2. env `SKIT_REGISTRY_MAPPING` (`getScopesFromEnv`) — runtime routing override;
 *   3. `LEGACY_ROUTING_SCOPES` — legacy safety net so an un-migrated kit's
 *      transitive private-scope deps still resolve via the proxy (no 404 on npmjs);
 *   4. the declared proxy deps' OWN scopes (from `proxySpecs`).
 *
 * ROUTING ONLY — carries NO group identity. Keeping the legacy keys here (vs an
 * empty set) is what preserves the public tokenless flow until kits migrate.
 *
 * ★ P5 (distkit adoption, layer-split): this function KEEPS its name + signature
 * (the `.npmrc` PROJECTION layer) but no longer owns the union algorithm — it now
 * ADAPTS core `deriveRoutingScopes(registryModel, extraScopes?, origins?)` (the
 * model-level SSOT). skit maps its 4 scope sources onto core's inputs:
 *   - manifest `registryScopes` -> a minimal RegistryModel (keys are all core
 *     reads for scope derivation; `group` is stubbed and never consulted);
 *   - env `SKIT_REGISTRY_MAPPING` (getScopesFromEnv) + `LEGACY_ROUTING_SCOPES`
 *     + the declared proxy deps' own scopes -> `extraScopes` overlay.
 * ★ LEGACY_ROUTING_SCOPES MUST stay in the overlay (safety net) — dropping it
 * empties the routing set for an un-migrated kit and its transitive private-scope
 * deps 404 on npmjs. The output is now SORTED (core stable UTF-16 order) rather
 * than insertion-order; the `.npmrc` consumer treats scopes as a set, so the
 * ordering change is purely cosmetic (see golden fixture).
 * @internal Exported for testing
 */
export function deriveProxyRoutingScopes(opts: {
  registryScopes?: string[];
  proxySpecs?: string[];
}): string[] {
  // Manifest `registry` scopes -> minimal RegistryModel. core.deriveRoutingScopes
  // consumes only the KEYS for scope derivation (group is required by the type but
  // never read here), so a stub group is safe and carries no identity.
  const registryModel: RegistryModel = {};
  for (const scope of opts.registryScopes ?? []) {
    registryModel[scope] = { group: '' };
  }

  // Overlay (extraScopes): env override ∪ legacy safety net ∪ declared proxy deps'
  // own scopes. core shape-filters + sorts + dedupes this against the registry keys.
  const extraScopes: string[] = [...getScopesFromEnv(), ...LEGACY_ROUTING_SCOPES];
  for (const spec of opts.proxySpecs ?? []) {
    const scope = scopeOf(spec);
    if (scope) extraScopes.push(scope);
  }

  return coreDeriveRoutingScopes(registryModel, extraScopes);
}

/**
 * Text of an execSync failure: the message plus captured stderr/stdout (npm puts
 * the HTTP status + URL there, not always in `message`). De-duplicated.
 */
function execErrorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const e = error as Error & { stderr?: unknown; stdout?: unknown };
  const parts = [e.message];
  for (const extra of [e.stderr, e.stdout]) {
    const t = typeof extra === 'string' ? extra : Buffer.isBuffer(extra) ? extra.toString('utf-8') : '';
    if (t.trim() !== '' && !e.message.includes(t.trim())) parts.push(t.trim());
  }
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// TEMP(D5): npm dependency ROUTE selection (hotfix). This whole block — route
// options, group name->id resolution, gitlab-direct URL derivation and the
// default proxy-first -> gitlab retry — is replaced by the D5 package
// (architecture/decisions/0003-dependency-location-model.md).
// ---------------------------------------------------------------------------

/** TEMP(D5): route an npm dep batch went through (for messages + tests). */
export type NpmDepRoute = 'gitlab' | 'proxy' | 'npmjs';

/**
 * TEMP(D5): how `installNpmDeps` routes deps. Mirrors the install command:
 * explicit `--source` wins; default follows the route the KIT actually used.
 */
export interface NpmDepRouteOptions {
  /** explicit `--source` of the install (unset = default chain). */
  source?: InstallSource;
  /** `--group` override — applies to dep gitlab-direct URLs too. */
  group?: string;
  /** route the kit download actually used (default chain only). */
  kitRoute?: 'gitlab' | 'proxy';
  onProgress?: (message: string) => void;
}

/** TEMP(D5): per-run cache of GitLab group name -> numeric id (`host|name`). */
const gitlabGroupIdCache = new Map<string, number>();

/** @internal TEMP(D5) test-only: reset the group id cache. */
export function resetGitlabGroupIdCache(): void {
  gitlabGroupIdCache.clear();
}

/**
 * TEMP(D5): GitLab group npm registry URL for a numeric group id.
 * @internal Exported for testing
 */
export function buildGitlabGroupNpmUrl(host: string, groupId: number): string {
  return `https://${host}/api/v4/groups/${groupId}/-/packages/npm/`;
}

/**
 * TEMP(D5): resolve a GitLab group NAME (or full path) to its numeric id via
 * `GET /api/v4/groups/<url-encoded name>` with the ambient token (anonymous when
 * null — a public group still resolves). A numeric input is returned as-is.
 * Cached per run. Fails loud naming the URL tried.
 * @internal Exported for testing
 */
export async function resolveGitlabGroupId(
  host: string,
  group: string,
  token: string | null
): Promise<number> {
  const trimmed = group.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const key = `${host}|${trimmed}`;
  const cached = gitlabGroupIdCache.get(key);
  if (cached !== undefined) return cached;
  const url = `https://${host}/api/v4/groups/${encodeURIComponent(trimmed)}`;
  let response: Response;
  try {
    response = await fetch(url, { headers: token ? { 'PRIVATE-TOKEN': token } : {} });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`GitLab group '${trimmed}' id lookup failed — GET ${url}: ${msg}`);
  }
  if (!response.ok) {
    throw new Error(
      `GitLab group '${trimmed}' id lookup failed — ${formatHttpFailure(response.status, url, { method: 'GET' })}` +
        (token ? '' : ' (anonymous — set GITLAB_TOKEN for a private group)')
    );
  }
  const body = (await response.json()) as { id?: unknown };
  if (typeof body.id !== 'number') {
    throw new Error(`GitLab group '${trimmed}' id lookup returned no numeric id — GET ${url}`);
  }
  gitlabGroupIdCache.set(key, body.id);
  return body.id;
}

/**
 * TEMP(D5): the GitLab-direct npm registry URL for `scope`, or undefined when no
 * group is known. Precedence: `--group` override > `registry[scope].url` >
 * group name (`registry[scope].group` > IST_GITLAB_GROUP > skit config) resolved
 * to its numeric id. @internal Exported for testing
 */
export async function resolveGitlabDepRegistryUrl(
  scope: string,
  registry: ScopeRegistryMapping,
  opts: { group?: string; token: string | null; host?: string }
): Promise<string | undefined> {
  const host = opts.host ?? getGitlabHost();
  if (opts.group && opts.group.trim() !== '') {
    return buildGitlabGroupNpmUrl(host, await resolveGitlabGroupId(host, opts.group, opts.token));
  }
  const declaredUrl = registry[scope]?.url;
  if (declaredUrl && declaredUrl.trim() !== '') return declaredUrl;
  const group = getGitlabGroup(registry, scope);
  if (!group) return undefined;
  return buildGitlabGroupNpmUrl(host, await resolveGitlabGroupId(host, group, opts.token));
}

/** Prefix an npm install failure with the route + registry URL tried (every failure names both). */
function withRoute(message: string, route: NpmDepRoute, registryUrl: string): string {
  return message.replace(
    /^(Failed to install npm dependencies \[[^\]]*\])/,
    `$1 via ${route} (${redactUrl(registryUrl)})`
  );
}

/** One failed proxy batch, kept so the default chain can decide on a retry. */
class NpmProxyBatchError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status: number | undefined) {
    super(message);
    this.name = 'NpmProxyBatchError';
    this.status = status;
  }
}

/**
 * Install npm dependencies using plain `npm` — the glpkg BINARY is NOT required
 * (free-pivot). Batches:
 * - 'npmjs': source 'npm' / npmjs-native scopes -> public npmjs registry.
 * - 'proxy': registry-proxy via a temporary scoped .npmrc (inherited proxy auth
 *            as env REFERENCES only — utils/npm-auth.ts; anonymous otherwise).
 *            Routing scope set: `deriveProxyRoutingScopes`.
 * - 'gitlab': GitLab group npm registry via a temporary scoped .npmrc with the
 *            ambient GitLab PAT (anonymous-tolerant).
 *
 * TEMP(D5) ROUTE RULES (hotfix; replaced by D5):
 * - `--source gitlab`: every non-npmjs dep goes gitlab-direct; the URL comes
 *   from `--group` / `registry[scope].url` / the group name resolved to its id.
 * - `--source proxy`: every non-npmjs dep goes via the proxy.
 * - default: follow the kit's actual route. Kit via gitlab -> deps gitlab-direct
 *   (where a group is known). Kit via proxy (or local) -> declared-url gitlab
 *   deps gitlab-direct, the rest proxy; a proxy 401/403 with a GitLab token
 *   available RETRIES those deps gitlab-direct, announced on onProgress.
 * Every failure names the route + registry URL tried.
 * @internal Exported for testing
 */
export async function installNpmDeps(
  dependencies: Record<string, string | NpmDependencySpec>,
  registryScopes: string[] = [],
  registry: ScopeRegistryMapping = {},
  route: NpmDepRouteOptions = {}
): Promise<NpmDepRoute[]> {
  const entries = Object.entries(dependencies);
  if (entries.length === 0) return [];
  const used: NpmDepRoute[] = [];
  const token = resolveAmbientGitlabToken();

  // TEMP(D5): the dep route mirrors the install route.
  const forceGitlab =
    route.source === 'gitlab' || (route.source === undefined && route.kitRoute === 'gitlab');
  const forceProxy = route.source === 'proxy';

  const npmSpecs: string[] = [];
  const proxySpecs: string[] = [];
  const gitlabEntries: { spec: string; scope: string; registryUrl: string }[] = [];
  for (const [name, rawValue] of entries) {
    const { version, source } = normalizeNpmDependency(rawValue);
    const spec = toNpmSpec(name, version);
    // ★ P5 (distkit adoption): npmjs-vs-other is the distkit routing matrix
    // authority (`planNpmInstall`): source 'npm' / npmjs-native scopes -> npmjs.
    const plan = planNpmInstall({ name, source });
    if (plan.batch === 'npmjs') {
      npmSpecs.push(spec);
      continue;
    }
    const scope = scopeOf(name);
    if (forceProxy) {
      proxySpecs.push(spec);
    } else if (forceGitlab) {
      // TEMP(D5): gitlab route -> every GitLab-scoped dep gitlab-direct.
      const registryUrl = scope
        ? await resolveGitlabDepRegistryUrl(scope, registry, { group: route.group, token })
        : undefined;
      if (scope && registryUrl) {
        gitlabEntries.push({ spec, scope, registryUrl });
      } else if (route.source === 'gitlab') {
        throw new Error(
          `Cannot install npm dependency '${spec}' via gitlab: no GitLab group known for ` +
            `${scope ? `scope '${scope}'` : 'an unscoped package'} — declare registry["${scope ?? '@scope'}"].group ` +
            `in skit.json, pass --group, or use --source proxy.`
        );
      } else {
        proxySpecs.push(spec); // default chain: no group -> proxy (old behavior)
      }
    } else if (plan.batch === 'gitlab' && scope && (route.group || registry[scope]?.url)) {
      // Default + kit via proxy: an explicit declared url (or --group) still
      // routes gitlab-direct, as before.
      const registryUrl = await resolveGitlabDepRegistryUrl(scope, registry, { group: route.group, token });
      if (registryUrl) gitlabEntries.push({ spec, scope, registryUrl });
      else proxySpecs.push(spec);
    } else {
      proxySpecs.push(spec);
    }
  }

  // Public npmjs deps: plain global install, default registry.
  // TEMP(D5): route line per batch (verbose) — which route + registry URL.
  const announce = (specs: string[], r: NpmDepRoute, url: string) =>
    route.onProgress?.(`npm deps [${specs.join(', ')}] via ${r} (${redactUrl(url)})`);

  if (npmSpecs.length > 0) {
    announce(npmSpecs, 'npmjs', NPMJS_REGISTRY);
    const command = buildNpmInstallCommand(npmSpecs);
    try {
      execSync(command, { stdio: 'pipe', encoding: 'utf-8' });
    } catch (error) {
      throw new Error(withRoute(formatNpmInstallError(npmSpecs, execErrorText(error)), 'npmjs', NPMJS_REGISTRY));
    }
    used.push('npmjs');
  }

  if (proxySpecs.length > 0) {
    announce(proxySpecs, 'proxy', getRegistryUrl());
    try {
      installProxyBatch(proxySpecs, registryScopes);
      used.push('proxy');
    } catch (error) {
      if (!(error instanceof NpmProxyBatchError)) throw error;
      // TEMP(D5): default-chain proxy -> gitlab RETRY. This silently switches
      // route, which ADR 0002/0003 forbid ("never switch route silently, always
      // record why") — so the failed route + URL and the retry route + URL are
      // ALWAYS printed (not verbose-only). Removed by D5.
      const denied = error.status === 401 || error.status === 403;
      if (route.source !== undefined || !denied || !token) {
        throw new Error(
          error.message +
            (route.source === undefined && denied && !token
              ? '\n  (no GitLab token available — set GITLAB_TOKEN to retry gitlab-direct)'
              : '')
        );
      }
      const retry: { spec: string; scope: string; registryUrl: string }[] = [];
      for (const spec of proxySpecs) {
        const scope = scopeOf(spec);
        let registryUrl: string | undefined;
        let lookupError = '';
        try {
          registryUrl = scope ? await resolveGitlabDepRegistryUrl(scope, registry, { group: route.group, token }) : undefined;
        } catch (e) {
          lookupError = e instanceof Error ? e.message : String(e);
        }
        if (!scope || !registryUrl) {
          throw new Error(
            `${error.message}\n  gitlab retry impossible for '${spec}': ` +
              (lookupError || `no GitLab group known for ${scope ? `scope '${scope}'` : 'an unscoped package'}`)
          );
        }
        retry.push({ spec, scope, registryUrl });
      }
      const proxyUrl = redactUrl(getRegistryUrl());
      const retryUrls = [...new Set(retry.map((e) => redactUrl(e.registryUrl)))].join(', ');
      const retryLine =
        `⚠ npm deps [${proxySpecs.join(', ')}]: proxy (${proxyUrl}) returned HTTP ${error.status} — ` +
        `retrying via gitlab (${retryUrls}) [TEMP(D5) fallback]`;
      if (route.onProgress) route.onProgress(retryLine);
      else console.warn(retryLine);
      try {
        await installGitlabBatch(retry, registry, route.group, token);
      } catch (gitlabError) {
        const cause = gitlabError instanceof Error ? gitlabError.message : String(gitlabError);
        throw new Error(
          `npm dependencies [${proxySpecs.join(', ')}] could not be installed.\n` +
            `  1) ${error.message}\n  2) gitlab retry: ${cause}`
        );
      }
      used.push('gitlab');
    }
  }

  if (gitlabEntries.length > 0) {
    announce(
      gitlabEntries.map((e) => e.spec),
      'gitlab',
      [...new Set(gitlabEntries.map((e) => e.registryUrl))].join(', ')
    );
    await installGitlabBatch(gitlabEntries, registry, route.group, token);
    used.push('gitlab');
  }
  return used;
}

/** Proxy batch (scoped temp .npmrc + inherited auth). Throws NpmProxyBatchError. */
function installProxyBatch(proxySpecs: string[], registryScopes: string[]): void {
  const registryUrl = getRegistryUrl();
  // Sibling-scope pre-registration: manifest `registry` scopes ∪ env ∪ legacy
  // safety net ∪ the declared proxy deps' own scopes, so transitive deps under
  // other private scopes resolve via the proxy too (no 404 on npmjs).
  const scopes = new Set<string>(deriveProxyRoutingScopes({ registryScopes, proxySpecs }));
  // Never route npmjs-native scopes through the proxy.
  const npmjsOverrides: Record<string, string> = {};
  for (const scope of getNpmjsNativeScopes()) {
    scopes.delete(scope);
    npmjsOverrides[scope] = NPMJS_REGISTRY;
  }
  // Auth inheritance: `${VAR}` env references ONLY (never a token on disk).
  const auth = resolveInheritedNpmAuth(registryUrl, process.env);
  const npmrc = writeScopedNpmrc([...scopes], registryUrl, npmjsOverrides, auth.lines);
  const command = buildNpmInstallCommand(proxySpecs);
  try {
    execSync(command, {
      stdio: 'pipe',
      encoding: 'utf-8',
      env: { ...process.env, ...auth.env, NPM_CONFIG_USERCONFIG: npmrc.path },
    });
  } catch (error) {
    const text = execErrorText(error);
    const message = withRoute(
      formatNpmInstallError(proxySpecs, text, Object.values(auth.env)),
      'proxy',
      registryUrl
    );
    throw new NpmProxyBatchError(message, parseNpmHttpFailure(redactSecrets(text))?.status);
  } finally {
    npmrc.cleanup();
  }
}

/**
 * GitLab-direct batch: ANONYMOUS-TOLERANT global install via a temporary scoped
 * .npmrc mapping each scope to its group-registry URL; the ambient PAT is
 * attached only if present. TEMP(D5): the manifest's other `registry` scopes are
 * mapped too (best effort) so transitive deps under sibling scopes resolve there.
 */
async function installGitlabBatch(
  gitlabEntries: { spec: string; scope: string; registryUrl: string }[],
  registry: ScopeRegistryMapping,
  group: string | undefined,
  token: string | null
): Promise<void> {
  const scopeEntries: GitlabScopeEntry[] = gitlabEntries.map((e) => ({
    scope: e.scope,
    registryUrl: e.registryUrl,
  }));
  const covered = new Set(scopeEntries.map((e) => e.scope));
  const native = new Set(getNpmjsNativeScopes());
  for (const scope of Object.keys(registry)) {
    if (covered.has(scope) || native.has(scope)) continue;
    try {
      const url = await resolveGitlabDepRegistryUrl(scope, registry, { group, token });
      if (url) scopeEntries.push({ scope, registryUrl: url });
    } catch {
      // best effort — only the deps' own scopes are mandatory
    }
  }
  const gitlabSpecs = gitlabEntries.map((e) => e.spec);
  const urls = [...new Set(gitlabEntries.map((e) => e.registryUrl))].join(', ');
  const npmrc = writeGitlabScopedNpmrc(scopeEntries, token);
  const command = buildNpmInstallCommand(gitlabSpecs);
  try {
    execSync(command, {
      stdio: 'pipe',
      encoding: 'utf-8',
      env: { ...process.env, NPM_CONFIG_USERCONFIG: npmrc.path },
    });
  } catch (error) {
    const message = formatNpmInstallError(
      gitlabSpecs,
      execErrorText(error),
      token ? [token] : []
    ).replace(/^Failed to install npm dependencies \[[^\]]*\]/, '');
    throw new Error(
      `Failed to install npm dependencies [${gitlabSpecs.join(', ')}] via gitlab (${redactUrl(urls)})` +
        `${token ? '' : ' (anonymous — set GITLAB_TOKEN for a private package)'}${message}`
    );
  } finally {
    npmrc.cleanup();
  }
}

/**
 * Compare two registry URLs for equality, ignoring trailing slashes (glpkg's
 * `proxy:status` echoes a canonicalized URL with a trailing `/`, ours has none).
 * @internal Exported for testing
 */
export function sameRegistryUrl(a: string, b: string): boolean {
  const strip = (s: string) => s.trim().replace(/\/+$/, '');
  return strip(a) === strip(b);
}

/**
 * Parse the human-readable output of `glpkg config proxy:status`, e.g.:
 *
 *   Proxy Configuration:
 *     URL:     https://registry-proxy.example.dev/
 *     Enabled: no
 *
 * Returns the configured proxy URL (empty string if unset) and whether the proxy
 * is enabled. Tolerant of "(not set)" / "none" placeholders. @internal Exported for testing
 */
export function parseGlpkgProxyStatus(output: string): { url: string; enabled: boolean } {
  const urlMatch = /URL:\s*(.+)/i.exec(output);
  const enabledMatch = /Enabled:\s*(\S+)/i.exec(output);
  let url = urlMatch ? urlMatch[1].trim() : '';
  if (/^(\(not set\)|none|-|)$/i.test(url)) url = '';
  const enabled = enabledMatch ? /^(yes|true|on|enabled)$/i.test(enabledMatch[1].trim()) : false;
  return { url, enabled };
}

/**
 * Compute the idempotent bootstrap plan for making `glpkg install --source proxy`
 * usable on a clean box (free-install track A):
 *
 *   1. `npm install -g @glpkg/cli` — only if the glpkg binary is absent. Public
 *      npmjs, tokenless; also breaks the glpkg self-install circular dependency.
 *   2. `glpkg config proxy:set <registryUrl>` — only if the configured proxy URL
 *      differs from ours (trailing-slash-insensitive).
 *   3. `glpkg config proxy:enable` — only if the proxy is not already enabled.
 *
 * Returns the list of shell commands to run in order. Already-satisfied steps are
 * omitted, so a fully-bootstrapped box yields an empty plan (idempotent).
 * @internal Exported for testing
 */
export function planGlpkgBootstrap(
  registryUrl: string,
  state: { binaryPresent: boolean; proxyUrl: string; proxyEnabled: boolean }
): string[] {
  const commands: string[] = [];
  if (!state.binaryPresent) {
    commands.push('npm install -g @glpkg/cli');
  }
  if (!sameRegistryUrl(state.proxyUrl, registryUrl)) {
    commands.push(`glpkg config proxy:set ${registryUrl}`);
  }
  if (!state.proxyEnabled) {
    commands.push('glpkg config proxy:enable');
  }
  return commands;
}

/** Probe whether the glpkg binary is on PATH and runnable. */
function isGlpkgBinaryPresent(): boolean {
  try {
    execSync('glpkg --version', { stdio: 'pipe', encoding: 'utf-8' });
    return true;
  } catch {
    return false;
  }
}

/** Read glpkg's current proxy config; falls back to unset/disabled on any error. */
function readGlpkgProxyStatus(): { url: string; enabled: boolean } {
  try {
    const out = execSync('glpkg config proxy:status', { stdio: 'pipe', encoding: 'utf-8' });
    return parseGlpkgProxyStatus(out);
  } catch {
    return { url: '', enabled: false };
  }
}

/**
 * Injectable IO for {@link ensureGlpkgBootstrap} — probes real glpkg state and
 * runs shell commands. Swapped out in unit tests. @internal
 */
export interface GlpkgBootstrapIO {
  probeBinary: () => boolean;
  probeProxy: () => { url: string; enabled: boolean };
  run: (command: string) => void;
}

const defaultGlpkgBootstrapIO: GlpkgBootstrapIO = {
  probeBinary: isGlpkgBinaryPresent,
  probeProxy: readGlpkgProxyStatus,
  run: (command: string) => {
    execSync(command, { stdio: 'pipe', encoding: 'utf-8' });
  },
};

/** Process-level memo so the bootstrap probe/run happens at most once per run. */
let glpkgBootstrapped = false;

/**
 * @internal Reset the once-per-process bootstrap memo (test-only helper).
 */
export function resetGlpkgBootstrapMemo(): void {
  glpkgBootstrapped = false;
}

/**
 * Ensure the glpkg binary exists and its registry-proxy config points at our
 * proxy and is enabled, so `glpkg install --source proxy` works on a clean box
 * (free-install track A). Reuses REGISTRY_PROXY_URL via {@link getRegistryUrl}
 * (SSOT) — no new hardcoded URL. Idempotent: each step is skipped when already
 * satisfied, and the whole routine is a no-op after the first successful call in
 * a process (recursive skit-dep installs bootstrap only once). Preserves the
 * tokenless invariant: it never writes auth — glpkg's own anonymous logic (no
 * token → no .npmrc auth line) is untouched.
 *
 * @returns the list of commands that were executed (empty when nothing to do).
 * @internal Exported for testing
 */
export async function ensureGlpkgBootstrap(
  registryUrl: string = getRegistryUrl(),
  io: GlpkgBootstrapIO = defaultGlpkgBootstrapIO
): Promise<string[]> {
  if (glpkgBootstrapped) return [];

  const proxy = io.probeProxy();
  const plan = planGlpkgBootstrap(registryUrl, {
    binaryPresent: io.probeBinary(),
    proxyUrl: proxy.url,
    proxyEnabled: proxy.enabled,
  });
  for (const command of plan) {
    io.run(command);
  }
  glpkgBootstrapped = true;
  return plan;
}

/**
 * Install CLI tools using glpkg.
 *
 * Routes gitlab-direct by default (`--source gitlab`) — CONSISTENT with the kit
 * tarball download default, so a public kit that already resolves gitlab-direct
 * for its tarball resolves its CLIs the same way (a public package resolves with
 * a null/anonymous token; a private one needs a GitLab PAT). `-g` remains
 * `--global` (unchanged). Only the `--source proxy` path bootstraps glpkg
 * (installing the binary if missing and pointing its proxy config at our registry
 * proxy) so `glpkg install --source proxy` does not throw on a clean box.
 */
async function installCliTools(
  clis: { name: string; package: string }[],
  source: InstallSource = 'proxy'
): Promise<void> {
  if (clis.length === 0) return;
  if (source === 'proxy') {
    await ensureGlpkgBootstrap();
  }
  for (const cli of clis) {
    const command = buildGlobalInstallCommand(cli.package, source);
    execSync(command, { stdio: 'pipe', encoding: 'utf-8' });
  }
}

/**
 * Run install scripts
 */
async function runScripts(scripts: string[], cwd: string): Promise<void> {
  for (const script of scripts) {
    execSync(script, { stdio: 'pipe', encoding: 'utf-8', cwd });
  }
}

/**
 * Install a skit package programmatically
 * Uses GitLab token from ~/.config/gitlab-config for authentication
 *
 * @example
 * ```ts
 * import { installSkit } from '@ist/skit/lib';
 *
 * // Basic install
 * const result = await installSkit('@ist/devtools-kit');
 *
 * // With version
 * const result = await installSkit('@ist/devtools-kit@1.0.0');
 *
 * // With progress callback
 * const result = await installSkit('@ist/private-kit', {
 *   onProgress: (msg) => console.log(msg),
 * });
 * ```
 */
export async function installSkit(
  packageSpec: string,
  options: InstallSkitOptions = {}
): Promise<InstallSkitResult> {
  const { dryRun = false, group, source, onProgress } = options;
  const depsMode = resolveDepsMode(options);
  // CLI installs default to the registry-proxy unless a source is given (restored
  // 0.1.32 default): `glpkg install --source gitlab` needs a glpkg scope mapping,
  // which an anonymous install on a clean machine does not have. (npm deps follow
  // the install route — TEMP(D5) — see installNpmDeps.)
  const depSource: InstallSource = source ?? 'proxy';

  const isDirectory = await isLocalDirectory(packageSpec);
  const sourceDir = isDirectory
    ? resolve(packageSpec)
    : join(STAGING_BASE, packageSpec.replace(/[@/]/g, '_'));
  const needsCleanup = !isDirectory;

  // TEMP(D5): route the kit download actually used (default chain), so npm deps follow it.
  let kitRoute: 'gitlab' | 'proxy' | undefined;

  try {
    onProgress?.(`Installing ${packageSpec}...`);

    // Step 1: Download or extract package. Dry-run fetches too (into staging,
    // removed in `finally`) — the manifest is needed for the component list and
    // dependency plan; nothing is installed.
    if (!isDirectory) {
      try {
        if (isLocalPath(packageSpec)) {
          onProgress?.('Extracting local package...');
          await extractLocalPackage(packageSpec, sourceDir);
        } else {
          onProgress?.('Downloading package...');
          kitRoute = await downloadKitViaExecutor(packageSpec, sourceDir, { group, source, onProgress });
        }
      } catch (error) {
        if (!dryRun) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Dry-run could not fetch '${packageSpec}' to read its manifest: ${message}`);
      }
    }

    // Step 2: Parse skit.json
    onProgress?.('Reading manifest...');
    const manifest = await parseSkitManifest(sourceDir);
    const componentCount = countComponents(manifest);

    // Step 2.5: Validate prompt install path (warning at install time)
    const promptPathError = validatePromptInstallPath(manifest);
    if (promptPathError) {
      onProgress?.(`WARNING: ${promptPathError}`);
    }

    // Step 3a: Plan global deps (dependencies.npm + components.clis). Always
    // computed (also under dryRun / --deps none) so callers see the plan.
    let depPlan = planDeps(collectDeclaredDeps(manifest), {
      mode: depsMode,
      skipDeps: options.skipDeps,
      lookup: options.installedVersionLookup ?? createGlobalVersionLookup(),
    });
    if (dryRun && options.checkNewerInRange) {
      depPlan = await annotateNewerInRange(depPlan, async (name, range) =>
        resolveRequestedVersion(name, range)
      );
    }
    if (depPlan.length > 0) {
      if (options.onDepPlan) {
        options.onDepPlan(depPlan, depsMode);
      } else {
        for (const line of formatDepPlan(depPlan, depsMode)) onProgress?.(line);
      }
    }
    // Risky changes (downgrade / prerelease→stable): ask the caller; a "no"
    // keeps the installed version. No callback => warn only (already printed).
    if (!dryRun && options.confirmChange) {
      const confirmed: DepPlanEntry[] = [];
      for (const entry of depPlan) {
        if (isRiskyChange(entry) && !(await options.confirmChange(entry))) {
          confirmed.push(declineChange(entry));
        } else {
          confirmed.push(entry);
        }
      }
      depPlan = confirmed;
    }
    const toInstall = new Set(depPlan.filter(needsInstall).map((e) => `${e.kind}:${e.name}`));
    // No downgrade (D10 ②, official): an installed global ABOVE the declared
    // range is kept — warn naming the kit + range responsible.
    // TEMP(D10 state P): a prerelease the range does not opt into is kept too
    // (replacing it may downgrade; no registry guard until the D10 package) —
    // warn so the mismatch is visible.
    for (const entry of depPlan) {
      if (!entry.aboveRange && !entry.prereleaseKept) continue;
      const kit = `${manifest.name}@${manifest.version}`;
      const warning = entry.aboveRange
        ? `⚠ ${entry.name}: installed ${entry.installed} is newer than kit range '${entry.range}' ` +
          `(${kit}) — kept (no downgrade; use --deps all to force)`
        : `⚠ ${entry.name}: installed prerelease ${entry.installed} is not in kit range ` +
          `'${entry.range}' (${kit}) — kept (not replaced; use --deps all to force)`;
      if (onProgress) onProgress(warning);
      else console.warn(warning);
    }

    // Step 3: Install dependencies
    if (depsMode !== 'none' && manifest.dependencies) {
      const deps = manifest.dependencies as SkitDependencies;

      if (deps.npm && Object.keys(deps.npm).length > 0) {
        const selected = Object.fromEntries(
          Object.entries(deps.npm).filter(([name]) => toInstall.has(`npm:${name}`))
        );
        const count = Object.keys(selected).length;
        onProgress?.(
          `Installing ${Object.keys(deps.npm).length} npm dependencies... (${count} to install, mode: ${depsMode})`
        );
        if (!dryRun && count > 0) {
          // Pass the manifest's declared `registry` scopes into the proxy routing
          // set (replaces the removed owner-group map keys as the primary source),
          // and the full mapping so a 'gitlab' dep can resolve its group-registry
          // URL from `registry[scope].url` (else it degrades to the proxy path).
          const registryMapping = manifest.registry ?? {};
          const registryScopes = Object.keys(registryMapping);
          // TEMP(D5): deps follow the install route (--source / --group / kit route).
          await installNpmDeps(selected, registryScopes, registryMapping, {
            source,
            group,
            kitRoute,
            onProgress,
          });
        }
      }

      // ★ `dependencies.skit` (skit-to-skit recursive install) is REMOVED: no kit
      // used it, and skit bundling is consolidated onto the snapshot package
      // manager. A manifest may still declare `deps.skit` (the field is retained
      // @deprecated for typing), but it is intentionally a no-op here — NOT
      // recursively installed. Declared skit deps are silently ignored (they carry
      // no install semantics any more); use the snapshot package manager instead.

      // pip/pypi deps are declared but NOT yet supported by skit (roadmap: distkit
      // ecosystem axis). Do NOT silently skip — emit a LOUD warning so declared
      // Python deps are visible. This is not an error; installation continues.
      // Warning is emitted regardless of dryRun.
      if (deps.pip && Object.keys(deps.pip).length > 0) {
        const names = Object.keys(deps.pip);
        const warning =
          `⚠ ${names.length} pip dependencies declared but NOT installed — ` +
          `skit does not yet support the pip/pypi ecosystem ` +
          `(roadmap: distkit ecosystem axis). Skipped: ${names.join(', ')}`;
        onProgress?.(warning);
        // Also surface prominently even when no onProgress sink is wired.
        if (!onProgress) {
          console.warn(warning);
        }
      }
    }

    // Step 4: Run pre-install scripts
    if (manifest.install?.pre && manifest.install.pre.length > 0) {
      onProgress?.('Running pre-install scripts...');
      if (!dryRun) {
        await runScripts(manifest.install.pre, sourceDir);
      }
    }

    // Step 5: Install CLI tools
    if (manifest.components.clis && manifest.components.clis.length > 0) {
      const selectedClis = manifest.components.clis.filter((cli) =>
        toInstall.has(`cli:${parsePackageSpec(cli.package).name}`)
      );
      onProgress?.(
        `Installing ${manifest.components.clis.length} CLI tools... (${selectedClis.length} to install, mode: ${depsMode})`
      );
      if (!dryRun && selectedClis.length > 0) {
        await installCliTools(selectedClis, depSource);
      }
    }

    // Step 5.5: Install hooks
    if (manifest.components.hooks && manifest.components.hooks.length > 0) {
      onProgress?.(`Installing ${manifest.components.hooks.length} hooks...`);
      if (!dryRun) {
        await installHooks(manifest.components.hooks, sourceDir, { dryRun });
      }
    }

    // Step 6: Shared-path check (also under dryRun). Plan every target path
    // without writing, and WARN for each path another installed kit also
    // records. Overwrite is NOT refused: kits legitimately ship the same file
    // (e.g. quality-check.md in tda-kit and qa-kit), and refusing would freeze it.
    const planned = await installAllComponents(manifest, sourceDir, DEFAULT_INSTALL_PATHS, { plan: true });
    const plannedTargets = planned.results.map((r) => r.targetPath);
    const registrySnapshot = await readRegistry();
    const othersOwn = pathsOwnedByOthers(registrySnapshot, manifest.name);
    for (const target of plannedTargets) {
      if (isMergedFile(target)) continue;
      const owners = othersOwn.get(contractPath(target));
      if (!owners) continue;
      const warning =
        `⚠ ${contractPath(target)} is also installed by ${owners.join(', ')} — ` +
        `${manifest.name} ${dryRun ? 'would overwrite' : 'overwrites'} it ` +
        `(kept on uninstall while another kit still records it)`;
      if (onProgress) onProgress(warning);
      else console.warn(warning);
    }

    // Step 7: Install components
    let summary: InstallSummary | undefined;
    if (!dryRun) {
      const previousKit = registrySnapshot[manifest.name] ?? null;
      onProgress?.('Installing components...');
      summary = await installAllComponents(manifest, sourceDir, DEFAULT_INSTALL_PATHS);

      // Step 7.5: Upgrade cleanup — AFTER the new files are written, delete only
      // the files the new version no longer ships, and never a path another
      // installed kit records (cross-kit delete fix; see removeKitFiles).
      if (previousKit) {
        onProgress?.('Removing files dropped by the new version...');
        const cleaned = await removeKitFiles(manifest.name, { keep: plannedTargets });
        for (const { file, owners } of cleaned.keptShared) {
          onProgress?.(`  kept ${file} (still installed by ${owners.join(', ')})`);
        }
      }

      // Step 7.6: Apply profile permission overlays (paid add-on grants perms to
      // a profile shipped by a separate base kit — e.g. smon-kit → tda-manager).
      let profileGrants: AppliedProfileGrants | undefined;
      if (manifest.profilePermissions && Object.keys(manifest.profilePermissions).length > 0) {
        onProgress?.('Applying profile permission overlays...');
        profileGrants = await applyProfilePermissions(manifest, { dryRun, onProgress });
      }

      // Register installation
      if (summary.failCount === 0 || summary.successCount > 0) {
        // A target that failed to write but was recorded by the previous version
        // is still on disk (old content) — keep tracking it so it is not orphaned.
        const previousKeys = new Set((previousKit?.files ?? []).map((f) => contractPath(expandPath(f))));
        const installedFiles = summary.results
          .filter((r) => r.success || previousKeys.has(contractPath(r.targetPath)))
          .map((r) => r.targetPath);
        await registerInstalledKit(manifest.name, manifest.version, installedFiles, profileGrants);
      }
    }

    // Step 8: Run post-install scripts
    if (manifest.install?.post && manifest.install.post.length > 0) {
      onProgress?.('Running post-install scripts...');
      if (!dryRun) {
        await runScripts(manifest.install.post, sourceDir);
      }
    }

    onProgress?.(`Installed ${manifest.name}@${manifest.version}`);

    // Belt-and-suspenders for programmatic / execSync callers (e.g. the snapshot
    // installer captures stderr, not the summary): NEVER return success:false with
    // an undefined `error`. When components failed, roll the first real per-component
    // failure (which carries the EACCES / write error) into a concise `error` string
    // so a caller that only inspects `result.error` still sees the true cause.
    const success = summary ? summary.failCount === 0 : true;
    let error: string | undefined;
    if (summary && summary.failCount > 0) {
      const firstFailed = summary.results.find((r) => !r.success);
      const detail = firstFailed
        ? `${firstFailed.component.name}: ${firstFailed.error ?? 'Unknown error'}`
        : 'Unknown error';
      error = `${summary.failCount} component(s) failed: ${detail}`;
    }

    return {
      success,
      packageName: manifest.name,
      version: manifest.version,
      summary,
      manifest,
      depPlan,
      depsMode,
      error,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      packageName: packageSpec,
      version: 'unknown',
      error: message,
    };
  } finally {
    if (needsCleanup) {
      await cleanupStaging(sourceDir);
    }
  }
}

/**
 * Global deps declared by a manifest, in plan order: `dependencies.npm` then
 * `components.clis` (each CLI also matches `--skip-dep <cli.name>`).
 * @internal Exported for testing
 */
export function collectDeclaredDeps(manifest: SkitManifest): DeclaredDep[] {
  const out: DeclaredDep[] = [];
  const npm = (manifest.dependencies as SkitDependencies | undefined)?.npm ?? {};
  for (const [name, raw] of Object.entries(npm)) {
    const { version } = normalizeNpmDependency(raw);
    out.push({ name, range: version || 'latest', kind: 'npm' });
  }
  for (const cli of manifest.components?.clis ?? []) {
    const { name, version } = parsePackageSpec(cli.package);
    out.push({ name, range: version || 'latest', kind: 'cli', aliases: [cli.name] });
  }
  return out;
}

/**
 * Download a skit package without installing
 *
 * @example
 * ```ts
 * import { downloadSkit } from '@ist/skit/lib';
 *
 * const result = await downloadSkit('@ist/devtools-kit', {
 *   outputDir: './downloads',
 * });
 * ```
 */
export async function downloadSkit(
  packageSpec: string,
  options: DownloadSkitOptions = {}
): Promise<DownloadSkitResult> {
  const { outputDir = join(process.cwd(), '.skit-downloads'), onProgress } = options;

  const targetDir = join(outputDir, packageSpec.replace(/[@/]/g, '_'));

  try {
    onProgress?.(`Downloading ${packageSpec}...`);
    await downloadKitViaExecutor(packageSpec, targetDir);
    onProgress?.(`Downloaded to ${targetDir}`);

    return {
      success: true,
      packageName: packageSpec,
      outputPath: targetDir,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      packageName: packageSpec,
      outputPath: targetDir,
      error: message,
    };
  }
}

/**
 * List all installed skit packages
 *
 * @example
 * ```ts
 * import { listSkits } from '@ist/skit/lib';
 *
 * const installed = await listSkits();
 * for (const [name, info] of Object.entries(installed)) {
 *   console.log(`${name}@${info.version}`);
 * }
 * ```
 */
export async function listSkits(): Promise<InstalledRegistry> {
  return listInstalledKits();
}

/**
 * Get info about a specific installed skit
 *
 * @example
 * ```ts
 * import { getSkitInfo } from '@ist/skit/lib';
 *
 * const info = await getSkitInfo('@ist/devtools-kit');
 * if (info) {
 *   console.log(`Version: ${info.version}`);
 *   console.log(`Installed: ${info.installedAt}`);
 * }
 * ```
 */
export async function getSkitInfo(packageName: string): Promise<InstalledKit | null> {
  return getInstalledKit(packageName);
}

/**
 * Uninstall a skit package
 *
 * @example
 * ```ts
 * import { uninstallSkit } from '@ist/skit/lib';
 *
 * const result = await uninstallSkit('@ist/devtools-kit');
 * ```
 */
export async function uninstallSkit(
  packageName: string,
  options: { onProgress?: (message: string) => void } = {}
): Promise<{ success: boolean; removedFiles: string[]; error?: string }> {
  const { onProgress } = options;

  try {
    onProgress?.(`Uninstalling ${packageName}...`);

    const kit = await getInstalledKit(packageName);
    if (!kit) {
      return {
        success: false,
        removedFiles: [],
        error: `Package ${packageName} is not installed`,
      };
    }

    // Revert any profile permission overlays this kit applied on install.
    if (kit.profileGrants && Object.keys(kit.profileGrants).length > 0) {
      onProgress?.('Reverting profile permission overlays...');
      await removeProfilePermissions(kit.profileGrants, { onProgress });
    }

    // Ownership-checked: a path another installed kit records is kept.
    const cleaned = await removeKitFiles(packageName);
    for (const { file, owners } of cleaned.keptShared) {
      onProgress?.(`Kept ${file} (still installed by ${owners.join(', ')})`);
    }
    const removedFiles = cleaned.removed;
    await unregisterKit(packageName);

    onProgress?.(`Removed ${removedFiles.length} files`);

    return {
      success: true,
      removedFiles,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      removedFiles: [],
      error: message,
    };
  }
}

/**
 * Result of orphan scan
 */
export interface OrphanResult {
  prompts: string[];
  profiles: string[];
}

/**
 * Recursively scan a directory for .md files
 */
async function scanMdFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        const nested = await scanMdFiles(fullPath);
        results.push(...nested);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        results.push(fullPath);
      }
    }
  } catch {
    // Directory may not exist
  }
  return results;
}

/**
 * Find prompts and profiles not managed by any installed skit
 *
 * @example
 * ```ts
 * import { findOrphans } from '@ist/skit/lib';
 *
 * const orphans = await findOrphans();
 * console.log('Unmanaged prompts:', orphans.prompts);
 * console.log('Unmanaged profiles:', orphans.profiles);
 * ```
 */
export async function findOrphans(): Promise<OrphanResult> {
  const registry = await listInstalledKits();

  // Collect all managed files from registry (expanded to absolute paths)
  const managedFiles = new Set<string>();
  for (const kit of Object.values(registry)) {
    for (const file of kit.files) {
      managedFiles.add(expandPath(file));
    }
  }

  // Scan prompts and profiles directories
  const promptsDir = expandPath('~/.ist/prompts');
  const profilesDir = expandPath('~/.ist/profiles');

  const [promptFiles, profileFiles] = await Promise.all([
    scanMdFiles(promptsDir),
    scanMdFiles(profilesDir),
  ]);

  // Filter to orphans and convert to relative paths from ~/.ist/
  const istDir = expandPath('~/.ist');

  const orphanPrompts = promptFiles
    .filter((f) => !managedFiles.has(f))
    .map((f) => f.slice(istDir.length + 1))
    .sort();

  const orphanProfiles = profileFiles
    .filter((f) => !managedFiles.has(f))
    .map((f) => f.slice(istDir.length + 1))
    .sort();

  return {
    prompts: orphanPrompts,
    profiles: orphanProfiles,
  };
}

/**
 * Remove orphaned files by their relative paths from ~/.ist/
 *
 * @param files - Relative paths from ~/.ist/ (e.g. 'prompts/foo.md')
 * @returns Array of successfully removed relative paths
 *
 * @example
 * ```ts
 * import { removeOrphans } from '@ist/skit/lib';
 *
 * const removed = await removeOrphans(['prompts/old.md', 'profiles/stale.md']);
 * console.log(`Removed ${removed.length} files`);
 * ```
 */
export async function removeOrphans(files: string[]): Promise<string[]> {
  const istDir = expandPath('~/.ist');
  const removed: string[] = [];

  for (const file of files) {
    const absolutePath = join(istDir, file);
    try {
      await unlink(absolutePath);
      removed.push(file);
    } catch {
      // File may already be gone
    }
  }

  return removed;
}
