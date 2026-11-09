import type { SessionClassifier } from '../types.js';
import { resolveProfileSessionRole } from '../profiles.js';
import { defaultProfilesDir } from '../paths.js';

/** Default ordering priority for the profile/sessionRole classifier (highest). */
export const PROFILE_ROLE_PRIORITY = 100;

/**
 * Built-in default plugin: `profileRoleClassifier`.
 *
 * Given `session.profile` (the LEAF profile name, e.g. `'qa-code'`), it locates
 * the profile file under the profiles dir, resolves the inheritance chain
 * (`extends` OR `profile-inherits`), and returns `{ sessionRole }` from the
 * first profile in the chain that declares `sessionRole`.
 *
 * Abstains (`null`) when there is no profile, no file, or no `sessionRole` in the
 * chain — letting lower-priority classifiers (e.g. the legacy fallback) decide.
 *
 * @param opts.profilesDir  Override the profiles directory (used by tests).
 */
export function createProfileRoleClassifier(opts?: {
  profilesDir?: string;
}): SessionClassifier {
  return (session) => {
    const profile = session?.profile;
    if (typeof profile !== 'string' || profile === '') return null;
    // Resolve the profiles dir lazily (only when actually classifying) so that
    // merely importing this module never calls `os.homedir()` — keeps the
    // package import-safe in non-Node/browser bundles.
    const profilesDir = opts?.profilesDir ?? defaultProfilesDir();
    const role = resolveProfileSessionRole(profile, profilesDir);
    if (!role) return null;
    return { sessionRole: role };
  };
}

/** Default-configured instance reading from `~/.ist/profiles`. */
export const profileRoleClassifier: SessionClassifier = createProfileRoleClassifier();
