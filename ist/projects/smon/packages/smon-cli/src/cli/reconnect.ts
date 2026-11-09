/**
 * reconnect command - Send SIGUSR1 to smon instances to reconnect to detection-server
 *
 * Session scoping: Same as stop.ts - automatically detects current IST session
 * from tmux and only targets instances that notify the current session.
 */

import { Command } from 'commander'
import { execSync } from 'child_process'
import {
  listRunningInstances,
  findInstancesByNotifySession,
} from '../state/index.js'

/**
 * Get current IST session name from tmux session
 * tmux session: ist--smon-mgr -> returns: smon-mgr
 */
function getCurrentSession(): string | null {
  try {
    const tmuxSession = execSync('tmux display-message -p "#S"', {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim()

    if (tmuxSession.startsWith('ist--')) {
      return tmuxSession.slice(5) // Remove 'ist--' prefix
    }
    return null
  } catch {
    return null
  }
}

const IST_SESSION = getCurrentSession()

/**
 * Send SIGUSR1 to a smon instance
 */
function sendReconnect(pid: number): boolean {
  try {
    process.kill(pid, 'SIGUSR1')
    return true
  } catch {
    return false
  }
}

/**
 * Register reconnect command
 */
export function registerReconnectCommand(program: Command): void {
  program
    .command('reconnect')
    .description('Reconnect smon instances to detection-server (scoped to current session by default)')
    .argument('[pid]', 'Specific PID to reconnect')
    .option('-a, --all', 'Reconnect all instances for current session')
    .option('--all-global', 'Reconnect ALL instances globally')
    .action((target: string | undefined, options) => {
      if (options.allGlobal) {
        handleReconnectAllGlobal()
        return
      }

      if (options.all || !target) {
        handleReconnectAll()
        return
      }

      handleReconnectTarget(target)
    })
}

/**
 * Handle reconnect for current session (default + --all)
 */
function handleReconnectAll(): void {
  if (IST_SESSION) {
    const myInstances = findInstancesByNotifySession(IST_SESSION)
    if (myInstances.length === 0) {
      console.log(`No smon instances notifying ${IST_SESSION}`)
      return
    }
    let count = 0
    for (const inst of myInstances) {
      if (sendReconnect(inst.pid)) {
        console.log(`Sent reconnect to PID ${inst.pid} (${inst.sessions.join(', ')})`)
        count++
      }
    }
    console.log(`Reconnected ${count} instance(s) for session: ${IST_SESSION}`)
    return
  }

  // No session detected - try all instances
  const instances = listRunningInstances()
  if (instances.length === 0) {
    console.log('No smon instances running')
    return
  }

  if (instances.length === 1) {
    // Only one instance - just reconnect it
    const inst = instances[0]
    if (sendReconnect(inst.pid)) {
      console.log(`Sent reconnect to PID ${inst.pid} (${inst.sessions.join(', ')})`)
    } else {
      console.error(`Failed to send reconnect to PID ${inst.pid}`)
      process.exit(1)
    }
    return
  }

  // Multiple instances, no session context
  console.error('Multiple smon instances running. Specify a target:\n')
  for (const inst of instances) {
    console.error(`  PID ${inst.pid}: ${inst.sessions.join(', ')} -> ${inst.notifySession}`)
  }
  console.error('\nUsage:')
  console.error('  smon reconnect <pid>         Reconnect specific instance')
  console.error('  smon reconnect --all-global  Reconnect all instances')
  process.exit(1)
}

/**
 * Handle --all-global flag
 */
function handleReconnectAllGlobal(): void {
  const instances = listRunningInstances()

  if (instances.length === 0) {
    console.log('No smon instances running')
    return
  }

  let count = 0
  for (const inst of instances) {
    if (sendReconnect(inst.pid)) {
      console.log(`Sent reconnect to PID ${inst.pid} (${inst.sessions.join(', ')} -> ${inst.notifySession})`)
      count++
    }
  }
  console.log(`\nReconnected ${count}/${instances.length} instance(s)`)
}

/**
 * Handle reconnect by specific PID
 */
function handleReconnectTarget(target: string): void {
  const pid = parseInt(target, 10)
  if (isNaN(pid)) {
    console.error(`Invalid PID: ${target}`)
    process.exit(1)
  }

  if (sendReconnect(pid)) {
    console.log(`Sent reconnect to PID ${pid}`)
  } else {
    console.error(`Failed to send reconnect to PID ${pid} (process not found?)`)
    process.exit(1)
  }
}
