/**
 * list command - List available sessions
 */

import { execSync } from 'child_process'
import { Command } from 'commander'

/**
 * List active tmux sessions with ist-- prefix
 */
function listSessions(): string[] {
  try {
    const output = execSync('tmux list-sessions -F "#{session_name}"', {
      encoding: 'utf-8',
    })
    return output
      .trim()
      .split('\n')
      .filter(s => s.startsWith('ist--'))
      .map(s => s.slice(5))  // remove ist-- prefix
  } catch {
    return []
  }
}

/**
 * Register list command
 */
export function registerListCommand(program: Command): void {
  program
    .command('list')
    .alias('ls')
    .description('List available sessions')
    .action(() => {
      const sessions = listSessions()
      if (sessions.length === 0) {
        console.log('No sessions found')
        return
      }
      console.log('Available sessions:')
      sessions.forEach(s => console.log(`  ${s}`))
    })
}
