/**
 * sbot's terminal backend (tmux-dip D10: only @ist/terminal-backend knows tmux).
 *
 * Two conventions, both chosen by `pickBackend` (pure OS switch: tmux on Linux/mac,
 * ConPTY on win32 — the tmux options are ignored there):
 *
 *   terminal()        `-t "=ist--name:W.P"` / `-t "=ist--name"`  — src/tmux.ts (legacy default)
 *   approverTerminal() `-t ist--name`  (no `=` anchor, no location) — SessionStrategy's
 *                      former `spawnSync('tmux', ['send-keys', '-t', 'ist--name', …])`
 *
 * Tests inject a CommandExecutor (`setTerminalExecutor`) to capture the tmux argv.
 */

import { pickBackend, type CommandExecutor, type ITerminalBackend } from '@ist/terminal-backend';

let executor: CommandExecutor | undefined;
let main: ITerminalBackend | null = null;
let approver: ITerminalBackend | null = null;

/** Default convention: `=ist--` exact-match target with `:window.pane`. */
export function terminal(): ITerminalBackend {
  return (main ??= pickBackend({ tmux: { exec: executor } }));
}

/** Approver-session convention: bare `ist--name` target (no `=`, no location suffix). */
export function approverTerminal(): ITerminalBackend {
  return (approver ??= pickBackend({
    tmux: { exec: executor, exactMatch: false, bareLocationTarget: true },
  }));
}

/** Test seam: route every tmux call through `exec` (undefined → the real execFile executor). */
export function setTerminalExecutor(exec?: CommandExecutor): void {
  executor = exec;
  main = null;
  approver = null;
}
