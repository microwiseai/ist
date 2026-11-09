/**
 * @ist/sesh-core - Current session identity
 *
 * Resolves "who am I" for the running process from the environment and, failing that, the
 * terminal backend's current session (@ist/terminal-backend — tmux / ConPTY). Pure identity —
 * no persisted data is read or written.
 */

import { pickBackend } from '@ist/terminal-backend';

/** Legacy tmux #S timeout, kept identical on the backend path (TmuxBackendOptions.timeoutMs). */
const CURRENT_SESSION_TIMEOUT_MS = 2000;

const stripIst = (raw: string): string => (raw.startsWith('ist--') ? raw.slice(5) : raw);

/**
 * Current session id, resolved through @ist/terminal-backend (tmux-dip). Same rule as the
 * removed sync getCurrentSessionId (≤0.5) and istate's copy:
 *   IST_SESSION_NAME | LOGSESSION_NAME | UCL_SESSION_ID | backend.getCurrentSession() (ist-- stripped)
 *   | 'default'.
 * Backend failure / timeout (2000ms, as legacy) / null / empty → 'default' (never throws).
 * tmux: `display-message -p #S` only when $TMUX is set (argv identical to legacy). ConPTY: the
 * backend-stamped IST_SESSION_NAME marker (already covered by the env step above).
 */
export async function getCurrentSessionIdAsync(): Promise<string> {
  const fromEnv =
    process.env.IST_SESSION_NAME || process.env.LOGSESSION_NAME || process.env.UCL_SESSION_ID;
  if (fromEnv) return fromEnv;
  try {
    const backend = pickBackend({
      tmux: { timeoutMs: CURRENT_SESSION_TIMEOUT_MS },
      conpty: { autoStartDaemon: false },
    });
    const raw = (await backend.getCurrentSession())?.trim();
    if (raw) return stripIst(raw);
  } catch {
    // swallow → 'default' (legacy semantics)
  }
  return 'default';
}

/** Current profile from the environment (IST_PROFILE | LOGSESSION_PROFILE), if any. */
export function getCurrentProfile(): string | undefined {
  return process.env.IST_PROFILE || process.env.LOGSESSION_PROFILE || undefined;
}
