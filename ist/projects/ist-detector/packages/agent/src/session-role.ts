/**
 * Host-side session role resolution.
 *
 * The dashboard's browser classifier reads a pre-resolved `sessionRole` off each
 * session. The browser cannot read `~/.ist/profiles`, so the role must be
 * resolved where the profile files live. In the production topology the ONLY
 * component with filesystem access to a given user's `~/.ist/profiles` is this
 * detector-agent (the monitor-server is a shared/cloud service). So the agent
 * resolves the role from the session's leaf profile and stamps it onto the
 * register payload; the monitor-server carries it through to the browser.
 *
 * Uses @ist/session-classifier's NODE entry (the fs-based `profileRoleClassifier`
 * resolves `sessionRole` from the leaf profile's own frontmatter). There is no
 * profile-name fallback: a profile that declares no `sessionRole` has no role.
 *
 * Fail-soft: any resolution error yields `undefined` (the session is sent
 * without a role).
 */

import { resolveRole } from '@ist/session-classifier'
import type { RegisteredClassifier } from '@ist/session-classifier'

/** Memoize profile -> role (profile files are effectively static per run). */
const roleCache = new Map<string, string | undefined>()

/**
 * Resolve a session role from its (leaf) profile name using the Node classifier
 * registry (reads `~/.ist/profiles`). Returns `undefined` if no role resolves or
 * on any error. Results are memoized per profile name.
 *
 * @param profile      Leaf profile name (e.g. 'qa-code').
 * @param classifiers  Optional classifier set (used by tests to point at a temp
 *                     profiles dir). When omitted, the host Node registry is used
 *                     and results are cached.
 */
export function resolveSessionRole(
  profile?: string,
  classifiers?: RegisteredClassifier[]
): string | undefined {
  if (!profile) return undefined
  const cacheable = classifiers === undefined
  if (cacheable && roleCache.has(profile)) return roleCache.get(profile)

  let role: string | undefined
  try {
    role = classifiers ? resolveRole({ profile }, classifiers) : resolveRole({ profile })
  } catch {
    role = undefined // fail-soft
  }
  if (cacheable) roleCache.set(profile, role)
  return role
}

/** @internal Clear the role cache (tests). */
export function _clearRoleCache(): void {
  roleCache.clear()
}
