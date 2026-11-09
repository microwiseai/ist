import { type TargetCli, detectCli } from './observer.js'

/**
 * The caller-given CLI kind (e.g. from session metadata — sesh config `cli`) when it is one of
 * 'claude' | 'codex' | 'other'; otherwise (absent / unknown value) `detectCli`. (0.5.1)
 */
export function resolveCli(given: unknown, pane: string, paneCommand?: string | null): TargetCli {
  if (given === 'claude' || given === 'codex' || given === 'other') return given
  return detectCli(pane, paneCommand)
}
