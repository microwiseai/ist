/**
 * Report 35 ③ — skit generic-executor consumption (kit-tarball path).
 *
 * skit STOPS hand-rolling a proxy-first downloader + `glpkg` binary shell-out for
 * kit tarballs. Instead it mirrors glpkg's own `installGeneric` (Phase A/B split):
 *   - distkit (policy SSOT)      → `resolveInstallDirective({ ecosystem:'generic' })`
 *     builds the generic `InstallDirective` (DIRECT import — provider-neutral).
 *   - glpkg executor (lib)       → `resolveGenericTarget` (Phase-A coordinate) +
 *     `execFetchGeneric` (Phase-B fetch) are CONSUMED, never reimplemented.
 *
 * This module owns the two skit-side pieces of that mirror:
 *   1. {@link buildKitDirective} — the thin distkit-router wrapper (glpkg's
 *      `buildGenericInstallDirective` equivalent).
 *   2. {@link createSkitAuthPort} — skit's `AuthPort` (identity is the CONSUMER's,
 *      per the routing↔access separation: distkit emits `tokenRequirement`, skit
 *      maps it to a credential).
 *
 * The download orchestration (`downloadKitViaExecutor`) lives in lib.ts (it needs
 * skit-internal helpers); this module stays pure + import-cycle-free.
 */
import { resolveInstallDirective } from '@microwiseai/distkit';
import type { InstallDirective } from '@microwiseai/distkit';
import type { AuthPort, AuthRequest } from '@glpkg/cli';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NotImplementedError } from './install-directive.js';

/** Kit download source: `gitlab` (token-direct, the default) or `proxy` (opt-in). */
export type KitSource = 'gitlab' | 'proxy';

/**
 * Build the generic kit `InstallDirective` via distkit's ONE router (mirrors
 * glpkg `buildGenericInstallDirective`). skit does NOT decide token/url — the
 * router does.
 *
 *  - `gitlab` (default / the FLIP): `gitlab-registry` + `authenticated` ⇒
 *    `tokenRequirement:'gitlab-pat'`, `urlSource:'gitlab-registry'`. The AuthPort
 *    is anonymous-tolerant, so a PUBLIC group registry still installs token-free
 *    (null token) while a private kit uses the PAT.
 *  - `proxy` (opt-in): `our-proxy` + **`public`** ⇒ `tokenRequirement:'none'`,
 *    preserving the existing ANONYMOUS public-proxy path (R6). `entitlement`
 *    (non-public proxy) is intentionally NOT produced here — skit has no
 *    license-api entitlement path, so the AuthPort fails loud if it ever appears.
 *
 * @throws when `source==='proxy'` but no proxy endpoint is provided.
 */
export function buildKitDirective(
  source: KitSource,
  proxyUrl?: string,
  group?: string
): InstallDirective {
  if (source === 'proxy') {
    if (!proxyUrl) {
      throw new Error(
        `--source proxy requires a proxy endpoint (set SKIT_REGISTRY or use the ` +
          `default registry proxy).`
      );
    }
    return resolveInstallDirective({
      resolvedFrom: 'our-proxy',
      accessTier: 'public',
      ecosystem: 'generic',
      proxy: { proxyRef: 'glpkg-proxy', endpoint: proxyUrl, ...(group ? { group } : {}) },
    });
  }
  return resolveInstallDirective({
    resolvedFrom: 'gitlab-registry',
    accessTier: 'authenticated',
    ecosystem: 'generic',
  });
}

/**
 * Resolve the ambient GitLab PAT the way glpkg's token manager does (parity with
 * the credential the old `glpkg install --generic` shell-out used):
 *   provided > GITLAB_TOKEN env > ~/.config/glpkg/token > ~/.config/gitlab-config/token
 * Returns `null` when none is configured (⇒ anonymous, public installs still work;
 * a private registry then 401/403s with an actionable message).
 * @internal Exported for testing.
 */
export function resolveAmbientGitlabToken(): string | null {
  const env = process.env.GITLAB_TOKEN?.trim();
  if (env) return env;
  const candidates = [
    join(homedir(), '.config', 'glpkg', 'token'),
    join(homedir(), '.config', 'gitlab-config', 'token'), // glpkg legacy dir
  ];
  for (const file of candidates) {
    try {
      const t = readFileSync(file, 'utf-8').trim();
      if (t) return t;
    } catch {
      // absent / unreadable → try next
    }
  }
  return null;
}

/**
 * skit's `AuthPort` (report 35 §3.3 option B). glpkg NEVER decides identity — the
 * directive emits `tokenRequirement` and this port maps it to a credential:
 *   - `none`        → null (anonymous public — expected).
 *   - `gitlab-pat`  → the provided token, else the ambient PAT, else null
 *                     (anonymous-tolerant: public kits install token-free; a
 *                     private kit without a token 401/403s loud downstream).
 *   - `entitlement` → fail-loud ({@link NotImplementedError}). skit has no
 *                     license-api entitlement path; `buildKitDirective` never
 *                     produces this, so it is a pure safety valve.
 *
 * @param providedToken an explicit credential (e.g. a future `--token`); when
 *                      omitted, the ambient PAT is used.
 */
export function createSkitAuthPort(providedToken?: string | null): AuthPort {
  return {
    resolveToken(req: AuthRequest): string | null {
      switch (req.tokenRequirement) {
        case 'none':
          return null;
        case 'gitlab-pat':
          if (providedToken) return providedToken;
          return resolveAmbientGitlabToken();
        case 'entitlement':
          throw new NotImplementedError(
            `skit cannot resolve an 'entitlement' (license-api) token for kit ` +
              `downloads yet. Use '--source gitlab' with a GitLab PAT for a private ` +
              `kit, or '--source proxy' for a public one.`
          );
        default:
          throw new NotImplementedError(
            `Unsupported tokenRequirement '${String(req.tokenRequirement)}' for kit download.`
          );
      }
    },
  };
}
