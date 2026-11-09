/**
 * cancel: Escape × N, then 500ms and one capture (the @ist/messenger-cancel 0.2.0 sequence, which
 * this replaces: it still called tmux through @ist/send-retry 0.3).
 *
 * Linux (linuxCancelIo): byte-identical tmux argv to what v0.7.3 ran (messenger-cancel 0.2.0 on its
 * nested @ist/send-retry 0.3.3) — exact-match targets:
 *   `has-session -t =X`, `send-keys -t =X: Escape`, `capture-pane -t =X: -p` (tmux-dip regression gate).
 * A bare `-t X` would prefix-match: with only ist--m10 alive, `-t ist--m1` reaches ist--m10.
 * win32: @ist/basic-messenger primitives (terminal-backend ConPTY, `m1` ↔ `ist--m1`, M10).
 *
 * Every io.sendEscape accounts its Escape into the active event-log scope (basic does it itself;
 * the Linux binding does it after tmux accepted the key), so `keys` = the Escapes that went out.
 */
import { execFile } from 'child_process'
import { promisify } from 'util'

export interface CancelIo {
  hasSession(s: string): Promise<boolean>
  sendEscape(s: string): Promise<void>
  /** Rejects when the pane cannot be read (→ success false, as messenger-cancel) */
  capture(s: string): Promise<string>
  sleep(ms: number): Promise<void>
}

export const ESCAPE_DELAY_MS = 100
export const POST_ESCAPE_DELAY_MS = 500

const execFileAsync = promisify(execFile)

/** v0.7.3 argv (send-retry 0.3.3 ran `tmux <words>` through a shell; names are [A-Za-z0-9._-]). */
export function linuxCancelIo(account: (key: string) => void, run = async (args: string[]) => (await execFileAsync('tmux', args)).stdout): CancelIo {
  return {
    hasSession: async (s) => { try { await run(['has-session', '-t', `=${s}`]); return true } catch { return false } },
    sendEscape: async (s) => { await run(['send-keys', '-t', `=${s}:`, 'Escape']); account('Escape') },
    capture: (s) => run(['capture-pane', '-t', `=${s}:`, '-p']),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  }
}

export async function cancelOnly(
  io: CancelIo,
  tmuxSession: string,
  opts: { escapeCount: number }
): Promise<{ success: boolean; error?: string }> {
  if (!(await io.hasSession(tmuxSession))) {
    return { success: false, error: `Session "${tmuxSession}" does not exist` }
  }
  try {
    for (let i = 0; i < opts.escapeCount; i++) {
      await io.sendEscape(tmuxSession)
      if (i < opts.escapeCount - 1) await io.sleep(ESCAPE_DELAY_MS)
    }
    await io.sleep(POST_ESCAPE_DELAY_MS)
    await io.capture(tmuxSession)
    return { success: true }
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) }
  }
}
