/**
 * Structured, fail-loud errors for the release engine (P4).
 *
 * ★ fail-loud contract (ADR 0001, "발행 게이트 (fail-loud, 우회 없음)"): every
 * gate throws a typed error with a stable `code`, never returns a soft/absorbed
 * result. Callers (and tests) branch on `code`, so wording can change without
 * breaking the contract. No gate is bypassable from inside core.
 */

/** Stable machine codes for every fail-loud branch. */
export type ReleaseErrorCode =
  // exact-version gate
  | 'EXACT_VERSION'
  // anonymous preflight closure
  | 'PREFLIGHT_UNAUTHORIZED' // 401 — private/hidden to the first (token-less) user
  | 'PREFLIGHT_NOT_FOUND' // 404 — unpublished / phantom pin
  | 'PREFLIGHT_STATUS' // any other non-2xx probe status
  | 'PREFLIGHT_UNSATISFIED' // resolved version does not satisfy the requested range
  | 'PREFLIGHT_PRERELEASE' // a tag/latest spec was promoted to a prerelease
  | 'PREFLIGHT_INDETERMINATE' // ADR 0006: install-verify probe stayed inconclusive after bounded retry — fail-closed
  | 'PREFLIGHT_MISCONFIGURED_PUBLIC' // ADR 0006: a dep DECLARED public returned 401 anonymously (real bug)
  | 'PREFLIGHT_EMPTY_CLOSURE' // ADR 0006 (M1): install-verify returned an empty closure — nothing verified — fail-closed
  | 'PREFLIGHT_VERIFIER_MISCONFIGURED' // ADR 0006 (L3): verifier injected but ecosystem/intendedPath missing (wiring)
  // immutable publish (idempotency)
  | 'IMMUTABLE_PUBLISH' // same {pkg}@{version}, different content — overwrite refused
  // access-sync coordination boundary
  | 'ACCESS_SYNC' // license-mgr call failed (missing PAT / 403 / 201+skippedDeps) — surfaced, not absorbed
  // semver / version bump
  | 'SEMVER';

/** Base class: carries a stable {@link ReleaseErrorCode} for branchable handling. */
export class ReleaseError extends Error {
  readonly code: ReleaseErrorCode;
  constructor(code: ReleaseErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
    this.name = new.target.name;
    // Preserve the prototype chain under transpilation targets.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** A malformed/unsupported semver value or spec. */
export class SemverError extends ReleaseError {
  constructor(message: string) {
    super('SEMVER', message);
  }
}

/** A publish gate (exact-version or anonymous preflight) blocked the release. */
export class PublishGateError extends ReleaseError {
  constructor(code: ReleaseErrorCode, message: string) {
    super(code, message);
  }
}

/**
 * Immutable-publish violation: a different-content artifact already exists at the
 * same `{pkg}@{version}` path. Overwriting is refused (bump instead).
 */
export class ImmutablePublishError extends ReleaseError {
  /** the existing (remote) content digest, if the registry reported one. */
  readonly existingDigest?: string;
  /** the local content digest we attempted to publish. */
  readonly localDigest: string;
  constructor(message: string, localDigest: string, existingDigest?: string) {
    super('IMMUTABLE_PUBLISH', message);
    this.localDigest = localDigest;
    this.existingDigest = existingDigest;
  }
}

/**
 * ★ Coordination-point error (ADR 0001, evidence (b) + "access-sync 호출"): the
 * access model / Bearer-PAT auth / `/api/admin/package-access/with-deps` schema
 * are the license-mgr domain. When that call fails — including a PARTIAL 201 that
 * skipped unowned-scope deps — the release engine does NOT absorb or route around
 * it. It surfaces this structured error (original cause + contract reference) so
 * the failure is a visible coordination point.
 */
export class AccessSyncCoordinationError extends ReleaseError {
  /** The license-mgr interface this call targets (for the coordination note). */
  readonly contractRef = 'license-mgr:/api/admin/package-access/with-deps';
  constructor(message: string, options?: { cause?: unknown }) {
    super('ACCESS_SYNC', message, options);
  }
}
