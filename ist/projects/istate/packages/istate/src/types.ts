/**
 * @ist/istate - Core types (self-contained)
 *
 * istate is a host-neutral lower-layer primitive: it has no runtime
 * dependency on any CLI package. `Result` is structurally identical to the
 * shape used by its consumers, so values mix freely (TypeScript structural
 * typing).
 */

/**
 * Canonical state scope.
 *
 * - `session`   — per-session store (`sessions/<id>.json`)
 * - `namespace` — per-namespace store (`namespaces/<name>.json`). This is the
 *                 neutral generalisation of the former `profile` scope; a
 *                 "profile" is simply one kind of namespace.
 * - `global`    — single shared store (`global.json`)
 */
export type StateScope = 'session' | 'namespace' | 'global';

/**
 * Scope as ACCEPTED on input. `'profile'` is a deprecated alias of
 * `'namespace'` and is normalised by {@link normalizeScope}; every public
 * function that takes a scope accepts this wider type so existing callers
 * passing `'profile'` keep compiling and working.
 */
export type StateScopeInput = StateScope | 'profile';

/** Normalise a scope input to its canonical {@link StateScope}. */
export function normalizeScope(scope: StateScopeInput): StateScope {
  return scope === 'profile' ? 'namespace' : scope;
}

/** Result type for operations - success case. */
export interface ResultOk<T> {
  success: true;
  data: T;
}

/** Result type for operations - error case. */
export interface ResultErr<E = string> {
  success: false;
  error: E;
}

/** Result type for operations. */
export type Result<T, E = string> = ResultOk<T> | ResultErr<E>;
