import type { RegisteredClassifier, Session } from './types.js';

/**
 * Provider for the "default" classifier set used when `resolveRole` is called
 * without an explicit list.
 *
 * This indirection keeps `resolve.ts` free of any static import of the
 * (Node-only) registry, so this module — and the browser entry that re-exports
 * it — never pulls `node:fs`/`node:os` into a browser bundle. The Node entry
 * (`index.ts`) imports the registry, which installs the real provider.
 */
let defaultClassifiersProvider: () => RegisteredClassifier[] = () => [];

/** @internal Wire up the default classifier provider (called by the registry). */
export function _setDefaultClassifiersProvider(
  provider: () => RegisteredClassifier[]
): void {
  defaultClassifiersProvider = provider;
}

/**
 * Run the registered classifiers and resolve the session's role.
 *
 * Ordering: classifiers are evaluated and every non-null match is ranked by
 * effective priority (the match's own `priority` if set, otherwise the
 * registration `priority`, otherwise `0`), highest first. The role of the
 * top-ranked match is returned. Ties keep registration order (stable sort).
 *
 * Fail-soft: a classifier that throws is treated as abstaining (`null`).
 *
 * @param session      The session to classify.
 * @param classifiers  Classifier set to use; defaults to the live registry
 *                     (empty unless the Node registry has been loaded).
 * @returns The resolved role, or `undefined` if no classifier matched.
 */
export function resolveRole(
  session: Session,
  classifiers: RegisteredClassifier[] = defaultClassifiersProvider()
): string | undefined {
  const matches: Array<{ role: string; priority: number; order: number }> = [];

  classifiers.forEach((rc, order) => {
    let match = null;
    try {
      match = rc.classifier(session);
    } catch {
      match = null; // fail-soft: a broken classifier must not break resolution
    }
    if (match && typeof match.sessionRole === 'string' && match.sessionRole !== '') {
      const priority = match.priority ?? rc.priority ?? 0;
      matches.push({ role: match.sessionRole, priority, order });
    }
  });

  if (matches.length === 0) return undefined;

  matches.sort((a, b) => b.priority - a.priority || a.order - b.order);
  return matches[0].role;
}
