/**
 * Scoped-rules feature flag (design §8.1).
 *
 * The scoped rule model (selectors, deny, matchers, v2 store) is implemented in
 * smon-cli, but the watch gate (smon-approval evaluateTierD) does not enforce it
 * yet (2b-gate). Until then the user-visible write path stays exactly v1:
 *   - `smon allow add <regex>` = immediate global allow, no --for needed, no v2 conversion
 *   - deny / --for / --matcher / --note / --yes / remove-by-id → refused, nothing stored
 * Read-only `smon rules list|explain` stay available.
 *
 * Flip to true together with the 2b-gate integration.
 */
export const SCOPED_RULE_WRITES_ENABLED = false

export const SCOPED_UNAVAILABLE =
  'is not available until the scoped-rules gate integration (2b-gate) — nothing was stored'
