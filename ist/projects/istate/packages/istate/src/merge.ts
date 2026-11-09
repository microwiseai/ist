/**
 * @ist/istate - State merging logic
 * Merges state from session > namespace > global
 */

import {
  listStateWithValues,
  getCurrentSessionId,
  getCurrentNamespace,
} from './state';

/**
 * Get merged state from all scopes
 * Priority: session > namespace > global
 *
 * @param sessionId - Session id (defaults to the current session)
 * @param namespace - Namespace (defaults to {@link getCurrentNamespace});
 *                    formerly named `profile`, positionally unchanged.
 */
export function getMergedState(
  sessionId?: string,
  namespace?: string
): Record<string, unknown> {
  const sid = sessionId || getCurrentSessionId();
  const ns = namespace || getCurrentNamespace();

  const globalState = listStateWithValues('global');
  const namespaceState = ns ? listStateWithValues('namespace', ns) : {};
  const sessionState = listStateWithValues('session', sid);

  return {
    ...globalState,
    ...namespaceState,
    ...sessionState,
  };
}
