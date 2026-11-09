import type { RegisteredClassifier } from './types.js';
import { _setDefaultClassifiersProvider } from './resolve.js';
import {
  profileRoleClassifier,
  PROFILE_ROLE_PRIORITY,
} from './plugins/profileRoleClassifier.js';
import {
  sessionRoleFieldClassifier,
  SESSION_ROLE_FIELD_PRIORITY,
} from './plugins/sessionRoleFieldClassifier.js';
import {
  legacyProfileClassifier,
  LEGACY_PROFILE_PRIORITY,
} from './plugins/legacyProfileClassifier.js';

/** Built-in classifiers, always present (Node/server defaults). */
export function builtinClassifiers(): RegisteredClassifier[] {
  return [
    {
      name: 'profileRoleClassifier',
      classifier: profileRoleClassifier,
      priority: PROFILE_ROLE_PRIORITY,
    },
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

let registered: RegisteredClassifier[] = builtinClassifiers();

/** Get the current set of registered classifiers (built-ins + plugins). */
export function getClassifiers(): RegisteredClassifier[] {
  return registered;
}

/** Register an additional classifier (e.g. from a plugin). */
export function registerClassifier(c: RegisteredClassifier): void {
  registered.push(c);
}

/** Reset the registry back to just the built-ins (useful for tests). */
export function resetClassifiers(): void {
  registered = builtinClassifiers();
}

// Install this registry as the default classifier source for `resolveRole`.
// Importing this module (only the Node entry does) activates the full registry.
_setDefaultClassifiersProvider(getClassifiers);
