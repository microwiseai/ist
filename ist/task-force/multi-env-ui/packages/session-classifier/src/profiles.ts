import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFrontmatter } from './frontmatter.js';
import { defaultProfilesDir } from './paths.js';

/** Frontmatter keys that declare an inheritance parent, newest first. */
const INHERIT_KEYS = ['profile-inherits', 'extends'] as const;

/**
 * Frontmatter keys that declare the session role, newest first.
 *
 * `sessionRole` is the standard (renamed) key; `tdaRole` is the legacy key that
 * the currently-deployed detector/dashboard builds and existing installed
 * `~/.ist/profiles` still use. Both are honored so a profile provisioned for
 * either the old or new stack resolves correctly (newer key wins if both present).
 */
const ROLE_KEYS = ['sessionRole', 'tdaRole'] as const;

/** Read the session role declared in frontmatter, honoring both keys. */
function roleOf(fm: Record<string, string>): string | undefined {
  for (const key of ROLE_KEYS) {
    const v = fm[key];
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return undefined;
}

/** Read + parse the frontmatter of `<profilesDir>/<name>.md`; null if absent. */
function readProfileFrontmatter(
  profilesDir: string,
  name: string
): Record<string, string> | null {
  try {
    const content = readFileSync(join(profilesDir, `${name}.md`), 'utf8');
    return parseFrontmatter(content);
  } catch {
    return null; // missing / unreadable profile — fail soft
  }
}

/** Resolve the inheritance parent declared in frontmatter, if any. */
function parentOf(fm: Record<string, string>): string | undefined {
  for (const key of INHERIT_KEYS) {
    const v = fm[key];
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return undefined;
}

/**
 * Walk the profile inheritance chain starting at `profileName` and return the
 * first `sessionRole` found.
 *
 * Inheritance is expressed by EITHER `extends` OR the newer `profile-inherits`
 * frontmatter key — both are honored (newer key wins if both present).
 *
 * Returns `undefined` if no profile in the chain declares `sessionRole`, or if
 * the leaf profile file is missing.
 */
export function resolveProfileSessionRole(
  profileName: string,
  profilesDir: string = defaultProfilesDir()
): string | undefined {
  let current: string | undefined = profileName;
  const visited = new Set<string>();

  while (current && !visited.has(current)) {
    visited.add(current);
    const fm = readProfileFrontmatter(profilesDir, current);
    if (!fm) break; // chain broken / file missing
    const role = roleOf(fm);
    if (role) return role;
    current = parentOf(fm);
  }
  return undefined;
}
