#!/usr/bin/env node
/**
 * Detection Agent
 *
 * Local agent that captures tmux sessions and sends to detection server.
 * Server handles all detection logic.
 */

import * as fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { getPidFile } from './config.js'
import { rotateLogFile } from './multi-agent.js'


// CLI entry point
async function main() {
  const args = process.argv.slice(2)

  // Check for --instance flag (PID isolation for multiple daemons)
  let instanceName: string | undefined
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--instance' || args[i] === '-i') {
      instanceName = args[i + 1]
    }
  }

  // Help
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: detector-agent [command] [options]

detector-agent captures your local tmux sessions and sends them to the hosted
detection service. Sign in once, then start it — it connects automatically.
A valid login is required (monitoring is a paid subscription service).

Getting started:
  detector-agent login                                  # Sign in (Google) — required first
  detector-agent start                                  # Start as background daemon

Commands:
  (default)             Run in foreground (auto-detect all ist-- sessions)
  start                 Start daemon in background
  stop                  Stop running daemon
  restart               Restart daemon
  attach                Stop daemon and restart in foreground
  status                Show daemon status
  rescan                Force rescan sessions (send SIGUSR1 to running agent)
  sync                  Sync unregistered sessions only (send SIGUSR2 to running agent)
  login [--force]       Sign in (Google) — required before start. Re-authenticates
                          automatically if the stored token is expired/invalid;
                          --force renews a still-valid token
  logout                Sign out (clear stored credentials)
  whoami                Show the currently logged-in user
  config                Manage persistent server configuration (get/set-servers/
                          add-mirror/remove-mirror/use-mode/unset)

Options:
  -i, --instance <name>   Instance name for PID isolation (allows multiple agents)
  --poll-interval <ms>    Polling interval in ms (default: 200)
  --token-tracking        Enable token tracking
  -h, --help              Show this help

Advanced options (not needed for normal use):
  -u, --server <url>      Override the hosted capture API URL(s) — dev/staging only.
                            Normal users never need this; the default points at the
                            hosted production service automatically.

Examples:
  detector-agent login                                  # Sign in (required first)
  detector-agent start                                  # Start as background daemon
  detector-agent                                        # Run in foreground
  detector-agent stop                                   # Stop daemon
  detector-agent restart                                # Restart daemon
  detector-agent attach                                 # Stop daemon, run in foreground
  detector-agent status                                 # Check if running
  detector-agent rescan                                 # Force rescan running agent
  detector-agent sync                                   # Re-register only missing sessions
  detector-agent whoami                                 # Show logged-in user
  detector-agent stop --instance dev                    # Stop a named instance
`)
    process.exit(0)
  }

  // Auth commands (login / logout / whoami). Delegated to @microwiseai/cli-auth via a
  // dynamic import so the daemon path pays zero load cost. The module may not be
  // installed yet (registry availability), so degrade gracefully with a clear hint.
  if (args[0] === 'login' || args[0] === 'logout' || args[0] === 'whoami') {
    const cmd = args[0]
    try {
      // `as string` defeats compile-time module resolution (dep may be absent); mirrors
      // the existing optional-dep pattern used for @ist/claude-token-reader.
      const mod = await import('@microwiseai/cli-auth' as string) as Record<string, unknown>
      const dflt = (mod.default as Record<string, unknown> | undefined) ?? {}
      const pick = (k: string) => mod[k] ?? dflt[k]
      // Expiry-aware wrapper: login re-auths when the stored JWT is missing/undecodable/
      // expired (or --force); whoami shows expiry and exits 1 when expired.
      const { runAuthCommand } = await import('./auth-cli.js')
      const code = await runAuthCommand(cmd, args.slice(1), {
        auth: {
          login: pick('login') as () => unknown,
          logout: pick('logout') as () => unknown,
          whoami: pick('whoami') as () => unknown,
          loginWithIdP: pick('loginWithIdP') as never,
          readCredentials: pick('readCredentials') as never,
        },
      })
      process.exit(code)
    } catch (err) {
      const code = (err as { code?: string })?.code
      if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
        console.error('[detector-agent] auth module unavailable, install @microwiseai/cli-auth to enable login/logout/whoami.')
        process.exit(1)
      }
      console.error(`[detector-agent] ${cmd} failed:`, err instanceof Error ? err.message : err)
      process.exit(1)
    }
  }

  // Config command — persistent server configuration (~/.ist/config.json).
  // Loaded on demand so the daemon hot path pays zero cost.
  if (args[0] === 'config') {
    const { runConfigCommand } = await import('./config-cli.js')
    const code = await runConfigCommand(args.slice(1))
    process.exit(code)
  }

  // Auth pre-check for background launches: the daemon's own fail-closed gate
  // only prints into the log file, so check here first and tell the user in the
  // terminal (exit EXIT_AUTH, nothing spawned / nothing stopped).
  if (args[0] === 'start' || args[0] === 'restart') {
    const { preflightAuth } = await import('./auth-preflight.js')
    const lines = preflightAuth()
    if (lines) {
      for (const l of lines) console.error(l)
      const { EXIT_AUTH } = await import('./auth.js')
      process.exit(EXIT_AUTH)
    }
  }

  // Helper: get running PID (instance-aware)
  const pidFile = getPidFile(instanceName)
  const instanceLabel = instanceName ? ` (instance: ${instanceName})` : ''
  const getRunningPid = (): number | null => {
    if (!fs.existsSync(pidFile)) return null
    const pid = parseInt(fs.readFileSync(pidFile, 'utf-8').trim(), 10)
    if (isNaN(pid)) return null
    try {
      process.kill(pid, 0)
      return pid
    } catch {
      return null
    }
  }

  // Status command
  if (args[0] === 'status') {
    const pid = getRunningPid()
    // Token expiry line (informational; exit code keeps meaning "daemon running").
    try {
      const { getToken } = await import('./config.js')
      const { getTokenStatus, describeTokenStatus } = await import('./token-status.js')
      const st = getTokenStatus(getToken())
      const line = describeTokenStatus(st)
      if (st.state === 'valid' || st.state === 'no-exp') console.log(line)
      else console.error(`⚠️  ${line}`)
    } catch { /* non-critical */ }
    if (pid) {
      console.log(`detector-agent is running (PID ${pid})${instanceLabel}`)
      process.exit(0)
    } else {
      console.log(`detector-agent is not running${instanceLabel}`)
      process.exit(1)
    }
  }

  // Stop command
  if (args[0] === 'stop') {
    const pid = getRunningPid()
    if (!pid) {
      console.log(`detector-agent is not running${instanceLabel}`)
      process.exit(0)
    }
    try {
      process.kill(pid, 'SIGTERM')
      // Wait for process to exit
      let retries = 10
      while (retries-- > 0) {
        await new Promise(r => setTimeout(r, 200))
        try {
          process.kill(pid, 0)
        } catch {
          console.log(`detector-agent stopped (PID ${pid})${instanceLabel}`)
          process.exit(0)
        }
      }
      // Force kill if still running
      process.kill(pid, 'SIGKILL')
      console.log(`detector-agent force killed (PID ${pid})${instanceLabel}`)
      process.exit(0)
    } catch (err) {
      console.error('Failed to stop:', err instanceof Error ? err.message : err)
      process.exit(1)
    }
  }

  // Start command (background daemon)
  if (args[0] === 'start') {
    const existingPid = getRunningPid()
    if (existingPid) {
      console.log(`detector-agent is already running (PID ${existingPid})${instanceLabel}`)
      process.exit(1)
    }

    // Fork child process with log file
    const { spawn } = await import('child_process')
    const fs = await import('fs')
    const logDir = process.env.IST_LOG_DIR ?? `${process.env.HOME}/.ist/logs`
    const logSuffix = instanceName ? `-${instanceName}` : ''
    const logFile = `${logDir}/detector-agent${logSuffix}.log`

    // Ensure log directory exists
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true })
    }

    // Pass --instance to child process, plus any other args (excluding 'start')
    const childArgs = [process.argv[1], ...args.slice(1)]
    if (instanceName && !args.includes('--instance') && !args.includes('-i')) {
      childArgs.push('--instance', instanceName)
    }

    // Rotate the log file if it has grown past the size limit before reopening.
    rotateLogFile(logFile)

    const logFd = fs.openSync(logFile, 'a')
    const child = spawn(process.execPath, childArgs, {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: { ...process.env }
    })
    child.unref()
    fs.closeSync(logFd)
    console.log(`detector-agent started (PID ${child.pid})${instanceLabel}`)
    console.log(`Logs: ${logFile}`)
    process.exit(0)
  }

  // Restart command
  if (args[0] === 'restart') {
    const pid = getRunningPid()
    if (pid) {
      process.kill(pid, 'SIGTERM')
      // Wait for exit
      let retries = 10
      while (retries-- > 0) {
        await new Promise(r => setTimeout(r, 200))
        try {
          process.kill(pid, 0)
        } catch {
          break
        }
      }
    }
    // Start new instance with log file
    const { spawn } = await import('child_process')
    const fs = await import('fs')
    const logDir = process.env.IST_LOG_DIR ?? `${process.env.HOME}/.ist/logs`
    const logSuffix = instanceName ? `-${instanceName}` : ''
    const logFile = `${logDir}/detector-agent${logSuffix}.log`
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true })
    }

    // Pass --instance to child process
    const childArgs = [process.argv[1], ...args.slice(1)]
    if (instanceName && !args.includes('--instance') && !args.includes('-i')) {
      childArgs.push('--instance', instanceName)
    }

    // Rotate the log file if it has grown past the size limit before reopening.
    rotateLogFile(logFile)

    const logFd = fs.openSync(logFile, 'a')
    const child = spawn(process.execPath, childArgs, {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: { ...process.env }
    })
    child.unref()
    fs.closeSync(logFd)
    console.log(`detector-agent restarted (PID ${child.pid})${instanceLabel}`)
    console.log(`Logs: ${logFile}`)
    process.exit(0)
  }

  // Attach command - stop daemon and restart in foreground
  if (args[0] === 'attach') {
    const pid = getRunningPid()
    if (pid) {
      console.log(`Stopping daemon (PID ${pid})${instanceLabel}...`)
      process.kill(pid, 'SIGTERM')
      let retries = 10
      while (retries-- > 0) {
        await new Promise(r => setTimeout(r, 200))
        try {
          process.kill(pid, 0)
        } catch {
          break
        }
      }
      // Force kill if still running
      try {
        process.kill(pid, 0)
        process.kill(pid, 'SIGKILL')
      } catch { /* already exited */ }
      console.log(`Daemon stopped. Starting in foreground...`)
    } else {
      console.log(`No daemon running${instanceLabel}. Starting in foreground...`)
    }
    // Fall through to foreground execution below (don't exit)
    // Remove 'attach' from args so it doesn't interfere with option parsing
    args.shift()
  }

  // Rescan command - send SIGUSR1 to running agent
  if (args[0] === 'rescan') {
    const pid = getRunningPid()
    if (!pid) {
      console.error(`detector-agent is not running${instanceLabel}`)
      process.exit(1)
    }
    process.kill(pid, 'SIGUSR1')
    console.log(`Sent rescan signal to detector-agent (PID ${pid})${instanceLabel}`)
    process.exit(0)
  }

  // Sync command - send SIGUSR2 to running agent (selective re-register)
  if (args[0] === 'sync') {
    const pid = getRunningPid()
    if (!pid) {
      console.error(`detector-agent is not running${instanceLabel}`)
      process.exit(1)
    }
    process.kill(pid, 'SIGUSR2')
    console.log(`Sent sync signal to detector-agent (PID ${pid})${instanceLabel}`)
    process.exit(0)
  }

  // Run multi-session auto-discovery daemon (HTTP capture client).
  const { runDaemon } = await import('./multi-agent.js')
  await runDaemon(instanceName)
}

const __filename = fileURLToPath(import.meta.url)
if (__filename === fs.realpathSync(process.argv[1])) main()

export { captureWithAnsi, isTmuxAvailable, sessionExists } from './tmux.js'
export type { AgentConfig, SessionStatus } from './types.js'
