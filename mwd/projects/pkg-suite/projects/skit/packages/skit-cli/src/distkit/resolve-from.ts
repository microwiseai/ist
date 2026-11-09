/**
 * P5 #1 — skit's injected `ResolveFromFn` (distkit consumer contract §2.A.1).
 *
 * Maps skit's consumer-side per-dependency routing INTENT (`DependencySource`:
 * `'npm' | 'proxy' | 'gitlab'`, plus the optional `ecosystem` axis) to a
 * canonical distkit install-origin (`ResolvedFrom`). This is the function skit
 * injects into `writeLock` via `WriteLockOptions.resolveFrom` — distkit itself
 * never derives the origin; the consumer (skit, which alone knows its
 * `NPMJS_NATIVE_SCOPES`) does.
 *
 * skit's existing `scopeOf` / `isNpmjsNativeScope` are REUSED verbatim (no
 * duplication) so the npmjs-native override (e.g. `@glpkg`) stays a single
 * source of truth shared with the `.npmrc` install path.
 *
 * ┌ Mapping rules (ordered; first match wins) ────────────────────────────────┐
 * │ 1. ecosystem omitted            ⇒ treated as 'npm'          (C4 default)   │
 * │ 2. ecosystem 'pypi' & src 'npm' ⇒ 'pypi-public'            (native PyPI)   │
 * │ 3. src 'npm' OR npmjs-native    ⇒ 'npmjs-public'           (public npmjs)  │
 * │    scope (e.g. @glpkg)                                                      │
 * │ 4. src 'proxy'                  ⇒ 'our-proxy'             (access proxy)    │
 * │ 5. src 'gitlab'                 ⇒ 'gitlab-pypi' (pypi) | 'gitlab-direct'    │
 * └────────────────────────────────────────────────────────────────────────────┘
 *
 * ★ PROVENANCE NOTE: today skit only ever PRODUCES the npm-family origins
 * (`npmjs-public` / `our-proxy`). The `pypi-public` / `gitlab-pypi` /
 * `gitlab-direct` branches are the P5 forward-compatible MAPPING ONLY — there is
 * no skit production source feeding a `'gitlab'` source or a `'pypi'` ecosystem
 * yet (pip/pypi install is roadmap; see lib.ts pip warning). Kept so the seam is
 * complete and so a future ecosystem/source needs no signature change.
 */
import type {
  ResolveFromFn,
  ResolvedFrom,
  DependencySource,
  Ecosystem,
} from '@microwiseai/distkit-schema';
import { scopeOf, isNpmjsNativeScope } from '../lib.js';

/**
 * skit's `ResolveFromFn` implementation. Signature matches the distkit contract
 * exactly: `(name, source, ecosystem?) => ResolvedFrom`. Pure + deterministic.
 */
export const resolveFrom: ResolveFromFn = (
  name: string,
  source: DependencySource,
  ecosystem?: Ecosystem
): ResolvedFrom => {
  // (1) C4: an omitted ecosystem means 'npm'.
  const eco: Ecosystem = ecosystem ?? 'npm';

  // (2) Native PyPI: a 'npm' (= native-registry) intent in the pypi ecosystem
  //     resolves from the public PyPI simple index. MUST precede the generic
  //     npmjs rule below, else pypi natives would mis-map to 'npmjs-public'.
  if (eco === 'pypi' && source === 'npm') {
    return 'pypi-public';
  }

  // (3) Public npmjs: an explicit 'npm' intent, OR an npmjs-native scope
  //     (e.g. @glpkg) regardless of the declared source — the proxy blocks npm
  //     fallback and 401s for these, so they always route to public npmjs.
  if (source === 'npm' || isNpmjsNativeScope(scopeOf(name))) {
    return 'npmjs-public';
  }

  // (4) Our access-controlling proxy.
  if (source === 'proxy') {
    return 'our-proxy';
  }

  // (5) Direct GitLab package registry — pypi index vs npm registry by ecosystem.
  if (source === 'gitlab') {
    return eco === 'pypi' ? 'gitlab-pypi' : 'gitlab-direct';
  }

  // Open-union tail: an unknown/extended DependencySource. skit routes unknown
  // intents through the proxy (its access authority) rather than guessing a
  // public/gitlab origin — matches skit's proxy-first default
  // (`normalizeNpmDependency` defaults bare deps to source 'proxy').
  return 'our-proxy';
};
