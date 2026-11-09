/**
 * Pane capture / key sending for sbot — via @ist/terminal-backend (tmux-dip D10).
 *
 * The names are kept for API compatibility ("tmux" helpers); the tmux argv is
 * byte-identical to the legacy `execSync('tmux …')` strings (golden:
 * __tests__/golden-tmux-argv.test.ts). Since 2.7.0 every helper is ASYNC
 * (the backend is promise-based); error semantics are unchanged
 * (false / '' / [] / null on failure).
 *
 * Intentional backend change: text keys are no longer shell-expanded — a
 * `$VAR` / `$(…)` / backtick in `sendKeys` text reaches the pane literally.
 */

import type { SessionTarget } from '@ist/terminal-backend';
import { terminal } from './terminal.js';

/**
 * IST sessions use 'ist--' prefix for tmux session names
 */
const IST_PREFIX = 'ist--';

/**
 * Convert session name to tmux session name (add ist-- prefix)
 */
export function toTmuxSessionName(sessionName: string): string {
  if (sessionName.startsWith(IST_PREFIX)) {
    return sessionName;
  }
  return `${IST_PREFIX}${sessionName}`;
}

export interface TmuxPane {
  sessionName: string;
  windowIndex: number;
  paneIndex: number;
  paneId: string;
}

/** Located target: the backend renders `=ist--<name>:<window>.<pane>`. */
function pane(sessionName: string, window: number, paneIndex: number): SessionTarget {
  return { session: toTmuxSessionName(sessionName), window, pane: paneIndex };
}

/**
 * Check if the terminal backend (tmux on Linux) is available
 */
export async function isTmuxAvailable(): Promise<boolean> {
  try {
    return await terminal().isAvailable();
  } catch {
    return false;
  }
}

/**
 * Check if a tmux session exists. Any failure (no session, no server, no tmux) → false.
 */
export async function sessionExists(sessionName: string): Promise<boolean> {
  try {
    return await terminal().hasSession({ session: toTmuxSessionName(sessionName) });
  } catch {
    return false;
  }
}

/**
 * Get list of all tmux sessions. Any failure (no server, no tmux, …) → [] — the
 * legacy meaning, kept explicitly whatever the backend's error policy.
 */
export async function listSessions(): Promise<string[]> {
  try {
    return (await terminal().listSessions()).map((s) => s.name);
  } catch {
    return [];
  }
}

/**
 * Capture content from a tmux pane
 */
export async function capturePane(
  sessionName: string,
  windowIndex: number = 0,
  paneIndex: number = 0,
  lines: number = 100,
  /** ansi: return the raw capture WITH escapes (tmux `-e`), e.g. to tell dim ghost text from input. */
  opts: { ansi?: boolean } = {}
): Promise<string> {
  try {
    const r = await terminal().capture(pane(sessionName, windowIndex, paneIndex), { lines, ansi: opts.ansi });
    return opts.ansi ? r.ansi ?? '' : r.content;
  } catch {
    return '';
  }
}

/**
 * Capture visible content from a tmux pane (what's currently displayed)
 */
export async function captureVisiblePane(
  sessionName: string,
  windowIndex: number = 0,
  paneIndex: number = 0
): Promise<string> {
  try {
    return (await terminal().capture(pane(sessionName, windowIndex, paneIndex))).content;
  } catch {
    return '';
  }
}

/**
 * Send keys (text) to a tmux pane
 */
export async function sendKeys(
  sessionName: string,
  keys: string,
  windowIndex: number = 0,
  paneIndex: number = 0,
  enterAfter: boolean = true
): Promise<boolean> {
  try {
    await terminal().sendKeys(pane(sessionName, windowIndex, paneIndex), keys, { enter: enterAfter });
    return true;
  } catch {
    return false;
  }
}

/**
 * Send a single key (tmux key name: Enter, Escape, C-c, Down, …) to a tmux pane
 */
export async function sendKey(
  sessionName: string,
  key: string,
  windowIndex: number = 0,
  paneIndex: number = 0
): Promise<boolean> {
  try {
    await terminal().sendKeys(pane(sessionName, windowIndex, paneIndex), key, { asKeyName: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Send Enter to approve a permission request (Claude Code uses arrow-based selection with Enter)
 * The first option "Yes" is already highlighted by default
 */
export async function sendApproval(
  sessionName: string,
  windowIndex: number = 0,
  paneIndex: number = 0
): Promise<boolean> {
  return sendKey(sessionName, 'Enter', windowIndex, paneIndex);
}

/**
 * Send 'n' to reject a permission request
 */
export async function sendRejection(
  sessionName: string,
  windowIndex: number = 0,
  paneIndex: number = 0
): Promise<boolean> {
  return sendKeys(sessionName, 'n', windowIndex, paneIndex, true);
}

/**
 * Send escape key (useful for canceling prompts)
 */
export async function sendEscape(
  sessionName: string,
  windowIndex: number = 0,
  paneIndex: number = 0
): Promise<boolean> {
  return sendKey(sessionName, 'Escape', windowIndex, paneIndex);
}

/**
 * Get the last N lines from a pane
 */
export async function getLastLines(
  sessionName: string,
  numLines: number = 50,
  windowIndex: number = 0,
  paneIndex: number = 0
): Promise<string[]> {
  const content = await capturePane(sessionName, windowIndex, paneIndex, numLines);
  return content.split('\n').filter(Boolean);
}

/**
 * Watch a pane for changes
 */
export async function watchPane(
  sessionName: string,
  callback: (content: string) => void,
  interval: number = 500,
  windowIndex: number = 0,
  paneIndex: number = 0
): Promise<() => void> {
  let lastContent = '';
  let running = true;

  const check = async () => {
    if (!running) return;

    const content = await capturePane(sessionName, windowIndex, paneIndex);
    if (content !== lastContent) {
      lastContent = content;
      callback(content);
    }

    setTimeout(check, interval);
  };

  await check();

  // Return stop function
  return () => {
    running = false;
  };
}

/**
 * Get pane dimensions
 */
export async function getPaneDimensions(
  sessionName: string,
  windowIndex: number = 0,
  paneIndex: number = 0
): Promise<{ width: number; height: number } | null> {
  try {
    const t = terminal();
    if (!t.getPaneSize) return null;
    return await t.getPaneSize(pane(sessionName, windowIndex, paneIndex));
  } catch {
    return null;
  }
}
