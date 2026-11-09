/**
 * distkit-core input contract.
 *
 * ★ Boundary rule (ADR 0001, "Lock 계층"): core does NOT depend on snapshot or
 * skit. It defines its OWN input contract here and consumers map their internal
 * shapes onto it. The shared *type vocabulary* (Installer, DependencySource,
 * InstallTarget, AccessTier, ResolveFromFn, …) is imported from the published
 * SSOT `@microwiseai/distkit-schema`, never re-declared.
 */
import type {
  Installer,
  DependencySource,
  InstallTarget,
  AccessTier,
  ResolveFromFn,
} from '@microwiseai/distkit-schema';

/**
 * One resolved package as handed to the lock writer by a consumer.
 *
 * This is the *pre-normalization* shape: `source` is the consumer-side axis
 * (npm|proxy|gitlab) that a {@link ResolveFromFn} maps to a canonical
 * `resolvedFrom`; `group`/`url` are the caller's routing hints, which the writer
 * reconciles through the npmjs-public invariant (`resolveGroupAndUrl`).
 *
 * Note there is intentionally NO `resolvedFrom` field here — it is *derived*,
 * never supplied, so a consumer cannot hand-pin an origin inconsistent with its
 * own ResolveFromFn.
 */
export interface ResolvedPackageInput {
  /** package name, e.g. "@ist/loggable-cli". */
  name: string;
  /** exact semver, pinned at resolution time by the consumer's resolver. */
  version: string;
  /** which tool performs the install (installer axis). */
  installer: Installer;
  /** consumer-side per-dep source axis; input to the ResolveFromFn. */
  source: DependencySource;
  /** routing hint: scope->group. Ignored (forced null) for npmjs-public. */
  group?: string | null;
  /** routing hint: registry url. Ignored (forced npmjs) for npmjs-public. */
  url?: string;
  /**
   * Authored numeric GitLab group id (ADR0005 Phase-2 §A / group-authority) —
   * the OFFLINE numeric authority surfaced from a matching PackageOrigin via
   * `resolvePackageOriginByIdentity`. Emitted verbatim onto the resulting
   * {@link LockEntry.gitlabGroupId} when present. A `(group, name)` PROJECTION
   * DISTINCT from the routing `group` slug; it never overrides `group`.
   * Additive + optional: absent ⇒ byte-identical serialization.
   */
  gitlabGroupId?: number;
  /** intended install location. */
  installTarget: InstallTarget;
  /** observed access tier (observation only; authority = license-mgr). */
  accessTier: AccessTier;
  /** transitive-resolver's isDirect. */
  isDirect: boolean;
  /** parent names (multi-parent); deduped + sorted by the writer. */
  requestedBy: string[];
}

/** Options for {@link writeLock}. */
export interface WriteLockOptions {
  /** target snapshot/skit + exact version, e.g. "@ist/beta@0.1.4". */
  generatedFor: string;
  /** integrity binding to the source manifest, e.g. "sha256:…". */
  manifestDigest: string;
  /**
   * Consumer-injected strategy mapping (name, source) -> canonical origin.
   * core defines only the contract; the consumer (which knows its
   * NPMJS_NATIVE_SCOPES etc.) provides the implementation.
   */
  resolveFrom: ResolveFromFn;
}

/** A manifest, either already-parsed or as raw JSON text, for digesting. */
export type ManifestInput = string | Record<string, unknown> | readonly unknown[];
