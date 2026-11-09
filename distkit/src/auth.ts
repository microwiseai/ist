/**
 * Pluggable auth seam — CONTRACT ONLY (no implementation; P4 fills this in).
 *
 * ★ Consumer contract (ADR 0001, "오너 전용 하드코딩 3종" #3): credentials must
 * NOT be baked to a single owner issuer (IST JWT / license). A third-party
 * author plugs in their OWN auth contract. This interface therefore fixes NO
 * server and NO issuer — it only says "given a routing target, produce request
 * headers". The resolver stays auth-agnostic (it decides routing, never
 * credentials), and access-tier authority remains the server SSOT (license-mgr),
 * never a value expressed or decided here.
 */

/**
 * The routing target an {@link AuthProvider} is asked to authenticate for. Both
 * fields are optional so a provider can key off whichever it uses (group,
 * registry url, or neither for anonymous/public routes). This mirrors the
 * resolver's routing shape — no access tier, no fixed issuer.
 */
export interface AuthTarget {
  /** registry scope -> group for this target (routing only). */
  group?: string;
  /** registry url for this target (routing only). */
  url?: string;
}

/**
 * Pluggable credential provider. Implementations decide their own auth scheme
 * (bearer token, basic, none) for a given routing target and return the HTTP
 * headers to attach. Returning an empty object means "no credentials" — the
 * public, token-less route (which must never regress).
 *
 * ★ Do not fix a server or issuer here: access authority = server SSOT
 * (license-mgr). This seam carries transport credentials, not access decisions.
 */
export interface AuthProvider {
  /**
   * @param target the routing target (group/url) being authenticated for.
   * @returns request headers to attach (possibly empty). May be async.
   */
  headersFor(target: AuthTarget): Promise<Record<string, string>> | Record<string, string>;
}
