/**
 * @ist/session-classifier/browser
 *
 * Browser-safe entry point. Imports NOTHING that touches `node:fs`/`node:os`,
 * so it can be bundled into web apps. Use this from frontend code (e.g. the
 * dashboard hooks). For Node/server usage (profile file reading, config-file
 * plugin loading) import the package root instead.
 */

import type { RegisteredClassifier } from './types.js';
import {
  sessionRoleFieldClassifier,
  SESSION_ROLE_FIELD_PRIORITY,
} from './plugins/sessionRoleFieldClassifier.js';
import {
  legacyProfileClassifier,
  LEGACY_PROFILE_PRIORITY,
} from './plugins/legacyProfileClassifier.js';

// SSOT contract types
export type {
  Session,
  ClassifierMatch,
  SessionClassifier,
  RegisteredClassifier,
} from './types.js';

// Core resolution (no Node imports)
export { resolveRole } from './resolve.js';

// Browser-safe classifiers
export {
  sessionRoleFieldClassifier,
  SESSION_ROLE_FIELD_PRIORITY,
} from './plugins/sessionRoleFieldClassifier.js';
export {
  legacyProfileClassifier,
  LEGACY_PROFILE_PRIORITY,
} from './plugins/legacyProfileClassifier.js';

/**
 * The default browser-safe classifier set, ordered by priority (desc):
 *   1. `sessionRoleFieldClassifier` — reads a pre-resolved `session.sessionRole`.
 *   2. `legacyProfileClassifier` — fallback `tda-worker`/`tda-manager` mapping.
 *
 * Pass this to {@link resolveRole} from frontend code:
 *   `resolveRole(session, browserClassifiers())`
 */
export function browserClassifiers(): RegisteredClassifier[] {
  return [
    {
      name: 'sessionRoleFieldClassifier',
      classifier: sessionRoleFieldClassifier,
      priority: SESSION_ROLE_FIELD_PRIORITY,
    },
    {
      name: 'legacyProfileClassifier',
      classifier: legacyProfileClassifier,
      priority: LEGACY_PROFILE_PRIORITY,
    },
  ];
}
