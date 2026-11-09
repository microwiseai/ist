import type { SessionClassifier } from '../types.js';

/**
 * Default ordering priority for the legacy fallback.
 * Strictly LOWER than {@link PROFILE_ROLE_PRIORITY} so a resolved `sessionRole`
 * always wins over the hard-coded name mapping.
 */
export const LEGACY_PROFILE_PRIORITY = 10;

/**
 * Backward-compat fallback plugin.
 *
 * For sessions whose `sessionRole` could not be resolved from profile frontmatter,
 * map the legacy well-known profile names directly:
 *   - `'tda-worker'`  => role `'worker'`
 *   - `'tda-manager'` => role `'manager'`
 *
 * Abstains (`null`) for anything else.
 */
export const legacyProfileClassifier: SessionClassifier = (session) => {
  const profile = session?.profile;
  if (profile === 'tda-worker') return { sessionRole: 'worker' };
  if (profile === 'tda-manager') return { sessionRole: 'manager' };
  return null;
};
