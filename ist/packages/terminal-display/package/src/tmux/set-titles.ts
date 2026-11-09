/**
 * tmux set-titles / set-titles-string  (PORTED from PoC, Mac-validated)
 *
 * Source of truth: projects/experimental/tmux-title-poc/src/set-titles.ts
 *
 * WHY THIS EXISTS (the 'node' bug):
 *   The legacy display path relies on `process.title` + OSC-0-via-stdout. Both fail on
 *   macOS Node 14+ (process.title is a no-op) and when the writing process is not a TTY
 *   (`process.stdout.isTTY === false`, e.g. detached start). tmux's own `set-titles` is
 *   driven via `tmux set-option ...` (now through @ist/terminal-backend), so it works regardless of isTTY: tmux
 *   itself emits the OSC-0 to the OUTER terminal (iTerm2 / Terminal.app / VSCode tab).
 *
 * ADDITIVE ONLY: this is a *parallel* path. The existing process.title / ANSI-OSC path is
 * left untouched. On isTTY-capable environments there is zero regression; on macOS/detach
 * this path is what actually updates the outer terminal tab.
 *
 * Command strings below are kept BYTE-IDENTICAL to the PoC (do not "improve" the options).
 *
 * Format variables for set-titles-string:
 *   #S - session name   #W - window name   #T - pane title
 *   #h - hostname short  #H - hostname full  #{pane_current_command} - running command
 */
import { getBackend } from './backend-bridge'

export interface SetTitlesOptions {
  /** set-titles on/off */
  enabled: boolean
  /** title format string (tmux format variables allowed) */
  titleString?: string
}

/** default tmux set-titles-string format (PoC parity) */
export const DEFAULT_TITLE_STRING = '#S:#W - #{pane_current_command}'

/** session-name focused format */
export const SESSION_FOCUSED_STRING = '#S'

/** window-name focused format */
export const WINDOW_FOCUSED_STRING = '#W'

/** pane-title focused format */
export const PANE_FOCUSED_STRING = '#T'

/** full-info format */
export const FULL_INFO_STRING = '#S:#I:#W - #T [#{pane_current_command}]'


/**
 * Enable/disable tmux set-titles and (optionally) set the title format string.
 *
 * NON-TMUX / FAILURE: resolves false silently (async since 0.7.0). Never throws — a missing tmux binary, no
 * running server, or a non-tmux host must never take down the calling CLI (principle #2).
 *
 * Delegated to backend.setGlobalOption (tmux-dip D10). tmux argv, byte-identical to the legacy
 * shell strings `tmux set-option -g set-titles on` / `tmux set-option -g set-titles-string "<s>"`:
 *   ['set-option','-g','set-titles','on'|'off']
 *   ['set-option','-g','set-titles-string',<titleString>]   (value verbatim, no shell)
 * ConPtyBackend throws Unsupported('global-option') → false.
 *
 * These are GLOBAL (`-g`) server-level options (exactly as in the PoC): they do not target a
 * specific session, so no session name is needed here. They take effect on the tmux server
 * that owns the just-created session.
 */
export async function setTitles(options: SetTitlesOptions): Promise<boolean> {
  const { enabled, titleString } = options

  try {
    const backend = await getBackend()
    if (typeof backend.setGlobalOption !== 'function') return false

    // set-titles on/off (global option) — byte-identical argv to PoC
    await backend.setGlobalOption('set-titles', enabled ? 'on' : 'off')

    // set-titles-string — byte-identical argv to PoC (only when enabling)
    if (titleString !== undefined && enabled) {
      await backend.setGlobalOption('set-titles-string', titleString)
    }

    return true
  } catch {
    // Not a tmux host / no server / tmux missing → silent no-op.
    return false
  }
}

/**
 * Read the current set-titles configuration (best-effort; empty strings on failure).
 * Async since 0.7.0. Delegated to backend.getGlobalOption → ['show-option','-g','-v',<option>].
 */
export async function getTitlesConfig(): Promise<{ enabled: string; titleString: string }> {
  const read = async (option: string): Promise<string> => {
    try {
      const backend = await getBackend()
      if (typeof backend.getGlobalOption !== 'function') return ''
      return await backend.getGlobalOption(option)
    } catch {
      return ''
    }
  }
  return {
    enabled: await read('set-titles'),
    titleString: await read('set-titles-string'),
  }
}
