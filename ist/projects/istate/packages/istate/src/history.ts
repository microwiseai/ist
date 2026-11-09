/**
 * @ist/istate - key-change history (switchboard R7) via @ist/istate-events.
 *
 * Called ONLY after the corresponding state write succeeded. Best-effort: never
 * throws, never changes istate behaviour or exit codes. Values are recorded as
 * len + hash; plaintext only for keys allowlisted in ~/.ist/state/history.config.json.
 * Disable with IST_ISTATE_EVENTS=off. Format/path/caps: see @ist/istate-events README.
 */

import { recordIstateEvent, type IstateEventInput } from '@ist/istate-events';
import { StateScopeInput, normalizeScope } from './types';

/** Map an istate scope + resolved id to the event's scope/id (profile → namespace; global → no id). */
export function historyTarget(
  scopeInput: StateScopeInput,
  id: string | undefined
): Pick<IstateEventInput, 'scope' | 'id'> {
  const scope = normalizeScope(scopeInput);
  return scope === 'global' || !id ? { scope } : { scope, id };
}

/** Record one history event. Never throws. */
export function recordHistory(input: IstateEventInput): void {
  try {
    recordIstateEvent(input);
  } catch {
    /* best-effort: history must never affect istate */
  }
}
