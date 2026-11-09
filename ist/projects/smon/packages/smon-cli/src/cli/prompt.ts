/**
 * prompt command - Print a session's current screen (raw prompt text) to stdout
 *
 * Useful when smon escalates an "unparseable/unknown permission prompt" and the
 * operator wants to see the actual question that is on screen. The escalation
 * notification also points here (via `ilogsession screen <session>`); this
 * command gives the same raw capture straight from smon.
 */

import { Command } from 'commander'
import { execSync } from 'child_process'

/**
 * Capture a session's current terminal screen via tmux.
 *
 * TODO: replace with @ist/loggable-tail's captureScreen(sessionName, { lines })
 * once it is published/available — a peer worker is adding that export. Until it
 * resolves, we reuse the same `tmux capture-pane` approach smon-core uses so the
 * behaviour is identical.
 */
export function captureScreen(sessionName: string, lines = 50): string | null {
  try {
    const tmuxSession = `ist--${sessionName}`
    const result = execSync(
      `tmux capture-pane -t ${tmuxSession} -p -S -${lines}`,
      { encoding: 'utf-8', timeout: 5000 }
    )
    return result.replace(/\s+$/, '') || null
  } catch {
    return null
  }
}

/**
 * Register prompt command
 */
export function registerPromptCommand(program: Command): void {
  program
    .command('prompt')
    .description("Print a session's current screen (raw prompt text) to stdout")
    .argument('<session>', 'Session name (without ist-- prefix)')
    .option('-n, --lines <n>', 'Number of scrollback lines to capture', '50')
    .action((session: string, options: { lines: string }) => {
      const lines = parseInt(options.lines, 10)
      const screen = captureScreen(
        session,
        Number.isNaN(lines) ? 50 : lines
      )
      if (screen == null) {
        console.error(`No screen for session: ${session} (session not found?)`)
        process.exit(1)
      }
      console.log(screen)
    })
}
