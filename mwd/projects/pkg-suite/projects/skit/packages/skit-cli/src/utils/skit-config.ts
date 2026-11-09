/**
 * skit installer-side config loader (P1 — registry generalization).
 *
 * A persistent, installer-owned config file that supplies defaults for the
 * generality-sensitive settings skit resolves at runtime. Today it carries ONLY
 * `registryUrl` (the default proxy/registry base); per-scope overrides and a
 * manifest-level default proxy are deliberately OUT of scope (see
 * docs/p1-registry-generalization-design.md §3, §8).
 *
 * Path (XDG-compliant): `$XDG_CONFIG_HOME/skit/config.json`, else
 * `~/.config/skit/config.json`. This is an INSTALLER-environment source — it
 * ranks below the explicit env overrides and above the built-in fallback (see
 * `getRegistryUrl` in lib.ts).
 *
 * Fail-soft by construction: a missing/unreadable file yields `{}` silently
 * (absence is the norm — preserves the zero-config built-in default), and a
 * present-but-malformed file yields `{}` with a single warning. It NEVER throws.
 *
 * The parsed result is cached at module scope (read once per process, like an
 * env var). Tests reset it via `resetSkitConfigCache()` or `vi.resetModules()`.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Installer config shape (P1: registryUrl; P2 T1: gitlabHost / gitlabGroup). */
export interface SkitConfig {
  /** Default proxy/registry base URL (layer ③ of getRegistryUrl). */
  registryUrl?: string;
  /**
   * Default GitLab host (P2 #4). Bare host (e.g. "gitlab.acme.com"); a scheme is
   * stripped by `getGitlabHost`. Layer ② of the host chain (below IST_GITLAB_HOST
   * env, above the built-in gitlab.com).
   */
  gitlabHost?: string;
  /**
   * Installer-default GitLab group name (P2 #5). Layer below the author's
   * manifest `registry[scope].group` and the IST_GITLAB_GROUP env.
   */
  gitlabGroup?: string;
}

let cached: SkitConfig | undefined;

/**
 * Resolve the config file path: `$XDG_CONFIG_HOME/skit/config.json` when
 * `XDG_CONFIG_HOME` is set (and non-empty), else `~/.config/skit/config.json`.
 * @internal Exported for testing.
 */
export function getSkitConfigPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg && xdg.length > 0 ? xdg : join(homedir(), '.config');
  return join(base, 'skit', 'config.json');
}

/** Read + parse the config file (no cache). @internal Exported for testing. */
export function readSkitConfig(): SkitConfig {
  const path = getSkitConfigPath();
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch {
    // Absent / unreadable → empty. This is the COMMON case (no config) and is
    // NOT a warning: it is exactly what preserves the zero-config built-in flow.
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: SkitConfig = {};
    if (typeof parsed.registryUrl === 'string') {
      out.registryUrl = parsed.registryUrl;
    }
    if (typeof parsed.gitlabHost === 'string') {
      out.gitlabHost = parsed.gitlabHost;
    }
    if (typeof parsed.gitlabGroup === 'string') {
      out.gitlabGroup = parsed.gitlabGroup;
    }
    return out;
  } catch {
    // Present but malformed → fail-soft: warn once, behave as if absent.
    console.warn(`⚠ skit config at ${path} is not valid JSON — ignoring it.`);
    return {};
  }
}

/** Load the installer config, cached for the process lifetime. */
export function loadSkitConfig(): SkitConfig {
  if (cached !== undefined) return cached;
  cached = readSkitConfig();
  return cached;
}

/** Clear the module-level cache (test seam). @internal */
export function resetSkitConfigCache(): void {
  cached = undefined;
}
