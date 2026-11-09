/**
 * access-sync trigger — via the license-mgr interface ONLY.
 *
 * ★ Domain boundary (ADR 0001, evidence (b) + "⚠ 도메인 경계"): the access model
 * (public/authenticated/licensed/restricted), the auth (WRITE =
 * `Authorization: Bearer <GitLab PAT>`; the READ-only admin-key is unused here),
 * and the `/api/admin/package-access/with-deps` schema are OWNED by license-mgr.
 * This module does NOT embed license logic, a credential, or a fixed server — it
 * only builds the request and calls the injected {@link LicenseAccessPort}.
 *
 * ★ Coordination point, not absorption: ANY failure the port raises is surfaced,
 * never swallowed or routed around — as a structured
 * {@link AccessSyncCoordinationError} (original cause + contract reference).
 * Critically, this includes PARTIAL success: the license-mgr contract can return
 * HTTP 201 while skipping deps under an unowned group scope (`skippedDeps`). The
 * adapter treats that as a failure and THROWS (never "201 ⇒ done"), so it reaches
 * here and becomes a visible coordination signal instead of a silent
 * access-registration gap after an otherwise-successful publish. (This module
 * makes no "2xx ⇒ success" assumption of its own — detection of a partial 2xx is
 * the adapter's job, since only the adapter sees the HTTP body.)
 */
import { AccessSyncCoordinationError } from './errors.js';
import type { AccessSyncRequest, LicenseAccessPort } from './ports.js';
import type { AccessTier, DistkitManifest } from '@microwiseai/distkit-schema';

/**
 * Documented default when a manifest omits `accessTier`: `'public'` — the
 * least-privileged, token-free tier. A publisher who declares no tier registers
 * a PUBLIC package; set `manifest.accessTier` explicitly to gate (D6).
 */
export const DEFAULT_ACCESS_SYNC_TIER: AccessTier = 'public';

/**
 * Resolve the access-sync tier from a publisher's authored manifest (ADR 0002
 * §D6 / N4). The manifest's `accessTier` is the publisher's AUTHORITATIVE tier
 * DECLARATION; access-sync merely REGISTERS it with license-mgr, which then
 * grants + enforces entitlement.
 *
 * ★ Domain boundary (same as {@link syncAccess}): this is a pure PASS-THROUGH of
 * the DECLARED tier — it does NOT judge, compute, or enforce access (authority =
 * license-mgr). It only selects which declared value becomes the access-sync
 * source, applying the documented default when the manifest omits one.
 *
 * @param manifest the authored manifest (only `accessTier` is read).
 * @param opts.default override the omitted-tier default (defaults to
 *   {@link DEFAULT_ACCESS_SYNC_TIER}).
 * @returns the declared tier, or the default when omitted.
 */
export function resolveAccessSyncTier(
  manifest: Pick<DistkitManifest, 'accessTier'>,
  opts: { default?: AccessTier } = {},
): AccessTier {
  return manifest.accessTier ?? opts.default ?? DEFAULT_ACCESS_SYNC_TIER;
}

/**
 * Trigger access-sync for a just-published package + its dep closure.
 *
 * @param request the `/admin/package-access/with-deps` payload.
 * @param license the injected license-mgr port.
 * @throws {AccessSyncCoordinationError} wrapping ANY failure from the port — the
 *   failure is surfaced (coordination point), never absorbed.
 */
export async function syncAccess(
  request: AccessSyncRequest,
  license: LicenseAccessPort,
): Promise<void> {
  try {
    await license.syncWithDeps(request);
  } catch (cause) {
    throw new AccessSyncCoordinationError(
      `access-sync failed for "${request.pkg}@${request.version}" via the license-mgr ` +
        `interface (POST /api/admin/package-access/with-deps). This is a coordination point — ` +
        `the release engine does not absorb or bypass license-mgr failures (a missing Bearer ` +
        `PAT, a 403 ownership mismatch, OR a 201 that skipped unowned-scope deps). Resolve the ` +
        `license-mgr contract/credentials and retry (the upsert is idempotent). Cause: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      { cause },
    );
  }
}
