/**
 * stop command - Stop smon instances
 *
 * Session scoping: Automatically detects current IST session from tmux
 * and only stops instances that notify the current session.
 * Use --force to override and stop all instances globally.
 */

import { Command } from 'commander'
import { execSync } from 'child_process'
import {
  listRunningInstances,
  stopInstance,
  stopAllInstances,
  stopInstancesByNotifySession,
  findInstancesByNotifySession,
  explicitSessions,
  isOnlySelfWatched,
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
 * Register stop command
 */
export function registerStopCommand(program: Command): void {
  program
    .command('stop')
    .description('Stop smon instances (scoped to current session by default)')
    .argument('[target]', 'PID or session name to stop')
    .option('-a, --all', 'Stop all instances for current session')
    .option('--all-global', 'Stop ALL instances globally (dangerous, affects other sessions)')
    .action((target: string | undefined, options) => {
      if (options.allGlobal) {
        handleStopAllGlobal()
        return
      }

      if (options.all) {
        handleStopAll()
        return
      }

      if (!target) {
        console.error('Usage: smon stop <pid|session>')
        console.error('       smon stop --all          (current session only)')
        console.error('       smon stop --all-global   (all sessions, dangerous)')
        process.exit(1)
      }

      handleStopTarget(target)
    })
}

/**
 * Handle --all flag (current session only)
 */
function handleStopAll(): void {
  // Session detected: stop only watches for that session
  if (IST_SESSION) {
    const myInstances = findInstancesByNotifySession(IST_SESSION)
    if (myInstances.length === 0) {
      console.log(`No smon instances notifying ${IST_SESSION}`)
      return
    }
    const count = stopInstancesByNotifySession(IST_SESSION)
    console.log(`Stopped ${count} instance(s) for session: ${IST_SESSION}`)
    return
  }

  // Session detection failed: error + guidance
  const instances = listRunningInstances()
  console.error('Cannot determine current session.')
  console.error('')
  console.error('   smon stop --all requires running inside an IST session (ist--*)')
  console.error('   to prevent accidentally stopping other sessions\' monitors.')
  console.error('')
  console.error('Options:')
  console.error('   smon stop <pid>         Stop specific instance by PID')
  console.error('   smon stop <session>     Stop instance watching specific session')
  console.error('   smon stop --all-global  Stop ALL instances globally (dangerous)')
  console.error('')
  if (instances.length > 0) {
    console.error('Running instances:')
    for (const inst of instances) {
      console.error(`   - PID ${inst.pid}: ${inst.sessions.join(', ')} -> ${inst.notifySession}`)
    }
  }
  process.exit(1)
}

/**
 * Handle --all-global flag (stop everything)
 */
function handleStopAllGlobal(): void {
  const instances = listRunningInstances()

  if (instances.length === 0) {
    console.log('No smon instances running')
    return
  }

  console.log(`Stopping ALL ${instances.length} smon instance(s) globally\n`)
  for (const inst of instances) {
    console.log(`  - PID ${inst.pid}: ${inst.sessions.join(', ')} -> ${inst.notifySession}`)
  }
  console.log('')
  const count = stopAllInstances()
  console.log(`Stopped ${count} instance(s)`)
}

/**
 * Handle stop by PID or session name
 */
function handleStopTarget(target: string): void {
  // Try as PID first
  const pid = parseInt(target, 10)
  if (!isNaN(pid)) {
    if (stopInstance(pid)) {
      console.log(`Stopped smon (PID ${pid})`)
    } else {
      console.error(`Failed to stop PID ${pid}`)
      process.exit(1)
    }
    return
  }

  // `smon stop collector` → the read-only prompt collector
  if (target === 'collector') {
    const collectors = listRunningInstances().filter(inst => inst.kind === 'collector')
    if (collectors.length === 0) {
      console.error('No prompt collector running')
      process.exit(1)
    }
    for (const inst of collectors) {
      if (stopInstance(inst.pid)) console.log(`Stopped prompt collector (PID ${inst.pid})`)
    }
    return
  }

  // Try as session name — explicitly watched sessions only. A daemon that merely
  // self-watches its notify target (the manager) is that manager's WORKER watch;
  // `smon stop <manager>` must not kill it.
  const running = listRunningInstances()
  const instances = running.filter(inst => explicitSessions(inst).includes(target))

  // A manager-only self-watch daemon (no workers, no patterns) exists only to watch
  // `target` (active or on standby behind the lock): `smon stop <manager>` stops it.
  const managerOnly = running.filter(inst =>
    inst.kind !== 'collector' && inst.roles?.selfWatch?.session === target &&
    explicitSessions(inst).length === 0 && !(inst.patterns?.length))
  if (instances.length === 0 && managerOnly.length > 0) {
    for (const inst of managerOnly) {
      if (stopInstance(inst.pid)) console.log(`Stopped smon (PID ${inst.pid}) — manager-only self-watch of ${target}`)
    }
    return
  }

  if (instances.length === 0) {
    const selfWatchers = running.filter(inst => isOnlySelfWatched(inst, target))
    console.error(`No smon watching session: ${target}`)
    for (const inst of selfWatchers) {
      console.error(`  (${target} is self-watched (approve-only) by PID ${inst.pid}, the watch for its workers [${explicitSessions(inst).join(', ')}] — not stopped.`)
      console.error(`   To stop that daemon: smon stop ${inst.pid}; to stop only the self-watch, restart it without --self-watch)`)
    }
    process.exit(1)
  }

  for (const inst of instances) {
    if (stopInstance(inst.pid)) {
      console.log(`Stopped smon (PID ${inst.pid}) watching ${target}`)
    }
  }
}
