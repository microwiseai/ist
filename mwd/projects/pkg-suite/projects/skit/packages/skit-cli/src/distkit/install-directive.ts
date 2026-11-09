/**
 * P5 #4 — install-time token/url decision via distkit's routing matrix
 * (Option 2, distkit consumer contract §2.A.4).
 *
 * skit STOPS deciding npm-vs-proxy ad hoc. The single credential/url-source
 * authority is core `resolveInstallDirective({ resolvedFrom, accessTier,
 * ecosystem })`. This thin skit adapter:
 *   1. maps a skit npm-dep (name + `DependencySource` + ecosystem) to a
 *      `ResolvedFrom` via skit's injected {@link resolveFrom},
 *   2. asks the matrix for the `InstallDirective`,
 *   3. projects that directive onto skit's two concrete install batches
 *      (public-npmjs default-registry, or anonymous proxy scoped-.npmrc),
 *   4. FAILS LOUD for directives skit has not wired yet (entitlement / gitlab).
 *
 * ★ C1 (no-token public regression) is preserved BY CONSTRUCTION: every batch
 * this returns has `tokenRequirement: 'none'`. A non-'none' requirement never
 * reaches an installer — it throws {@link NotImplementedError} instead, so no
 * code path can silently attach (or silently skip) a credential.
 */
import { resolveInstallDirective } from '@microwiseai/distkit';
import type { InstallDirective } from '@microwiseai/distkit';
import type { AccessTier, Ecosystem, ResolvedFrom } from '@microwiseai/distkit-schema';
import type { NpmDependencySource } from '../types/skit.js';
import { resolveFrom } from './resolve-from.js';

/**
 * A capability skit has not implemented yet (entitlement token injection,
 * per-dep gitlab-pat npm install). Thrown fail-loud so an unwired credential
 * path can NEVER silent-allow or fabricate a token. Distinct `code` for callers.
 */
export class NotImplementedError extends Error {
  readonly code = 'NOT_IMPLEMENTED';
  constructor(message: string) {
    super(message);
    this.name = 'NotImplementedError';
    Object.setPrototypeOf(this, NotImplementedError.prototype);
  }
}

/**
 * Which concrete skit install batch a dep lands in.
 *   - 'npmjs'  — public npmjs default registry (token-free).
 *   - 'proxy'  — anonymous scoped .npmrc against the registry-proxy (token-free).
 *   - 'gitlab' — the scope's GitLab group registry, ANONYMOUS-TOLERANT: a public
 *                package installs token-free; a private one attaches the ambient
 *                GitLab PAT at install time (mirrors the kit-tarball AuthPort).
 */
export type SkitInstallBatch = 'npmjs' | 'proxy' | 'gitlab';

/** The resolved plan for one npm dependency: its origin, matrix directive, batch. */
export interface SkitInstallPlan {
  resolvedFrom: ResolvedFrom;
  directive: InstallDirective;
  /** 'npmjs' ⇒ public npmjs default registry; 'proxy' ⇒ anonymous scoped .npmrc. */
  batch: SkitInstallBatch;
}

/**
 * Decide how to install one npm dependency, authoritative per the routing matrix.
 *
 * `accessTier` is an OBSERVATION (authority = license-mgr). skit has NO
 * non-public npm-dependency install path today, so it defaults to `'public'` —
 * which, for both `npmjs-public` and `our-proxy`, yields `tokenRequirement:
 * 'none'` (C1 / O2-public). The `entitlement` branch is therefore unreachable in
 * production now; it exists (and throws) so the moment a licensed tier is fed in,
 * the missing license-mgr contract fails loud instead of installing wrongly.
 */
export function planNpmInstall(opts: {
  name: string;
  /** skit per-dep source intent ('npm' | 'proxy'). */
  source: NpmDependencySource;
  /** observed access tier; defaults 'public' (skit has no non-public npm path). */
  accessTier?: AccessTier;
  /** package ecosystem; defaults 'npm' (skit npm deps). */
  ecosystem?: Ecosystem;
}): SkitInstallPlan {
  const ecosystem: Ecosystem = opts.ecosystem ?? 'npm';
  const accessTier: AccessTier = opts.accessTier ?? 'public';
  const resolvedFrom: ResolvedFrom = resolveFrom(opts.name, opts.source, ecosystem);
  const directive = resolveInstallDirective({ resolvedFrom, accessTier, ecosystem });

  switch (directive.tokenRequirement) {
    case 'none': {
      // C1 / O2-public: token-free. urlSource selects the concrete batch.
      if (directive.urlSource === 'canonical-npmjs') {
        return { resolvedFrom, directive, batch: 'npmjs' };
      }
      if (directive.urlSource === 'proxy') {
        return { resolvedFrom, directive, batch: 'proxy' };
      }
      if (directive.urlSource === 'gitlab-registry') {
        // gitlab-direct at the PUBLIC tier: anonymous group-registry read. Routes
        // to the same anonymous-tolerant 'gitlab' batch as the gitlab-pat case —
        // the install step attaches a PAT only if one is ambient (public stays
        // token-free). This is NOT the C1 proxy invariant, but it is token-free.
        return { resolvedFrom, directive, batch: 'gitlab' };
      }
      // canonical-pypi with 'none' is not an npm-dep shape.
      throw new NotImplementedError(
        `token-free install for urlSource '${directive.urlSource}' is not wired for npm deps ` +
          `(resolvedFrom='${resolvedFrom}')`
      );
    }
    case 'entitlement':
      // ★ HOLD (our-proxy + non-public). Real entitlement-token injection format
      // is owned by license-mgr and not yet contracted (§5). Fail loud — never a
      // silent allow, never a fabricated token.
      throw new NotImplementedError('entitlement injection pending license-mgr contract');
    case 'gitlab-pat': {
      // gitlab-direct at a non-public tier. skit resolves this ANONYMOUS-TOLERANT
      // (kit-tarball parity): the 'gitlab' batch attaches the ambient GitLab PAT
      // when present and falls back to an anonymous read when absent (a truly
      // private package then 401/403s loud). npm-family only; a gitlab-pypi
      // (pip) dep is still roadmap and fails loud below.
      if (directive.urlSource === 'gitlab-registry' && directive.installer !== 'pip') {
        return { resolvedFrom, directive, batch: 'gitlab' };
      }
      throw new NotImplementedError(
        `gitlab-pat install for urlSource '${directive.urlSource}' / installer ` +
          `'${directive.installer}' is not wired for npm deps (resolvedFrom='${resolvedFrom}')`
      );
    }
    default:
      throw new NotImplementedError(
        `unhandled tokenRequirement '${directive.tokenRequirement}'`
      );
  }
}
