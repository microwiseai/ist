/**
 * @ist/session-classifier
 *
 * Open/Closed pluggable session-role classifier. New cases are added by
 * registering classifiers (in-process) or by listing external plugin packages
 * in `~/.ist/classifiers.json` — never by editing the core resolver.
 */

// SSOT contract types
export type {
  Session,
  ClassifierMatch,
  SessionClassifier,
  RegisteredClassifier,
  ClassifierConfig,
  ClassifierLogger,
} from './types.js';

// Core resolution
export { resolveRole } from './resolve.js';

// Registry
export {
  getClassifiers,
  registerClassifier,
  resetClassifiers,
  builtinClassifiers,
} from './registry.js';

// Config-file plugin loader
export { loadClassifiersFromConfig } from './configLoader.js';
export type { LoadOptions } from './configLoader.js';

// Built-in plugins
export {
  createProfileRoleClassifier,
  profileRoleClassifier,
  PROFILE_ROLE_PRIORITY,
} from './plugins/profileRoleClassifier.js';
export {
  sessionRoleFieldClassifier,
  SESSION_ROLE_FIELD_PRIORITY,
} from './plugins/sessionRoleFieldClassifier.js';
export {
  legacyProfileClassifier,
  LEGACY_PROFILE_PRIORITY,
} from './plugins/legacyProfileClassifier.js';

// Browser-safe helpers (also available via the '@ist/session-classifier/browser' entry)
export { browserClassifiers } from './browser.js';

// Lower-level helpers (useful for custom plugins / tooling)
export { resolveProfileSessionRole } from './profiles.js';
export { parseFrontmatter } from './frontmatter.js';
export { defaultProfilesDir, defaultConfigPath } from './paths.js';
