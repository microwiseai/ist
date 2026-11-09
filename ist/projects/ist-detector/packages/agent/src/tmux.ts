/**
 * Tmux Capture Utilities
 *
 * T1.3a: delegates to @ist/terminal-backend (pickBackend → TmuxBackend on Linux,
 * ConPtyBackend on win32). No direct child_process/tmux calls remain here.
 *
 * Byte-identity (Linux): the TmuxBackend emits the EXACT same `tmux ...` command strings this
 * wrapper used to emit — locked by tmux.golden.test.ts. The ist-detector CONVENTION differs from
 * the session-guard/sbot default: NO `ist--` prefix, NON-exact-match target (no `=`), UNQUOTED
 * `-t`, has-session redirected to /dev/null.
 *
 * Public function signatures are unchanged (still async, same params/returns).
 */

import { pickBackend } from '@ist/terminal-backend'
import type { ITerminalBackend } from '@ist/terminal-backend'
import type { CaptureResult } from './types.js'

// ist-detector tmux convention (see banner). maxBuffer preserves the legacy 10MB capture cap.
const backend: ITerminalBackend = pickBackend({
  tmux: {
    prefix: '',
    exactMatch: false,
    quoteTarget: false,
    hasSessionRedirect: true,
    maxBuffer: 10 * 1024 * 1024,
  },
})

/**
 * Check if tmux is available
 */
export async function isTmuxAvailable(): Promise<boolean> {
  return backend.isAvailable()
}

/**
 * Check if session exists
 */
export async function sessionExists(sessionName: string): Promise<boolean> {
  return backend.hasSession({ session: sessionName })
}

/**
 * List all tmux sessions
 */
export async function listSessions(): Promise<string[]> {
  const sessions = await backend.listSessions()
  return sessions.map((s) => s.name).filter(Boolean)
}

/**
 * Capture tmux pane content
 */
export async function capturePane(
  sessionName: string,
  options: { tailLines?: number; pane?: string; stripAnsi?: boolean } = {}
): Promise<CaptureResult> {
  const { tailLines = 100, pane = '0', stripAnsi = true } = options

  // Byte-identical command: `tmux capture-pane -t <session>:<pane> -p -e -S -<tailLines>`.
  // We always request ANSI (`-e`) from the backend, then strip in-process when requested —
  // exactly as the legacy wrapper did.
  const result = await backend.capture(
    { session: sessionName, pane },
    { ansi: true, lines: tailLines }
  )

  let content = stripAnsi ? (result.content ?? '') : (result.ansi ?? '')
  content = content.trimEnd()

  return {
    content,
    lineCount: content.split('\n').length,
    capturedAt: new Date()
  }
}

/**
 * Capture with both stripped and raw ANSI content
 */
export async function captureWithAnsi(
  sessionName: string,
  options: { tailLines?: number; pane?: string } = {}
): Promise<{ stripped: CaptureResult; ansi: CaptureResult }> {
  const { tailLines = 100, pane = '0' } = options

  const [stripped, ansi] = await Promise.all([
    capturePane(sessionName, { tailLines, pane, stripAnsi: true }),
    capturePane(sessionName, { tailLines, pane, stripAnsi: false })
  ])

  return { stripped, ansi }
}

/**
 * Watch for content changes
 */
export function watchPane(
  sessionName: string,
  callback: (result: CaptureResult) => void,
  options: { intervalMs?: number; tailLines?: number; pane?: string } = {}
): { stop: () => void } {
  const { intervalMs = 200, tailLines = 100, pane = '0' } = options

  let lastContent = ''
  let running = true

  const poll = async () => {
    while (running) {
      try {
        const result = await capturePane(sessionName, { tailLines, pane })
        if (result.content !== lastContent) {
          lastContent = result.content
          callback(result)
        }
      } catch { /* Session might have ended */ }
      await new Promise(r => setTimeout(r, intervalMs))
    }
  }

  poll()
  return { stop: () => { running = false } }
}
