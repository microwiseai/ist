import type { SessionClassifier } from '../types.js';

/**
 * Default ordering priority for the field-based classifier.
 * Below the file-reading {@link PROFILE_ROLE_PRIORITY} (the on-disk profile is
 * authoritative) but above the {@link LEGACY_PROFILE_PRIORITY} fallback.
 */
export const SESSION_ROLE_FIELD_PRIORITY = 90;

/**
 * Browser-safe classifier: read a pre-resolved `sessionRole` field off the session.
 *
 * The fs-based {@link profileRoleClassifier} can only run where `~/.ist/profiles`
 * is readable (the producer / detector). That producer stamps the resolved role
 * onto the session; in the browser (dashboard) this classifier simply reads that
 * field. No `node:fs`/`node:os` — safe to bundle for the web.
 *
 * Reads the standard `sessionRole` field first, then the legacy `tdaRole` field
 * (still stamped by the currently-deployed detector build), so a session produced
 * by either the old or new producer classifies correctly.
 *
 * Abstains (`null`) when neither field is present, letting the legacy fallback
 * handle plain `tda-worker`/`tda-manager` sessions.
 */
export const sessionRoleFieldClassifier: SessionClassifier = (session) => {
  const pick = (v: unknown): string | undefined =>
    typeof v === 'string' && v !== '' ? v : undefined;
  const role = pick(session?.sessionRole) ?? pick(session?.tdaRole);
  if (role) return { sessionRole: role };
  return null;
};
