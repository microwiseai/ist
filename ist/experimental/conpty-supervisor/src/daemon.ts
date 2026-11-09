#!/usr/bin/env node
/**
 * Daemon entry — the standalone supervisor process (PLAN §2.7).
 *
 * Boots a Supervisor + PipeServer and listens on the control pipe. On Windows this MUST run
 * under the native `C:\nvm4w\nodejs\node.exe` (ConPTY). The devkit spawns it detached; here we
 * also support foreground mode for debugging (logs tee to stdout).
 *
 * Env:
 *   IST_SUPERVISOR_PIPE     — override pipe/socket path
 *   IST_SUPERVISOR_CONPTY_DLL=1 — use node-pty useConptyDll path
 *   IST_SUPERVISOR_LOG      — append log file path (in addition to stdout)
 *   IST_SUPERVISOR_HOST=1   — per-session HOST mode (set by the router, 0.5+): the process exits when
 *                             its session ends (exit or kill), when the create fails, or when no
 *                             create arrives within IST_SUPERVISOR_HOST_ORPHAN_MS (default 30000).
 *
 * Any mode: the `shutdown` op ends the process (before 0.5 the server closed but the process could
 * linger — the "daemon.js left behind after shutdown{scope:'all'}" finding).
 */

import fs from 'node:fs'
import { Supervisor } from './Supervisor.js'
import { PipeServer } from './pipe-server.js'
import { defaultPipePath } from './protocol.js'

async function main(): Promise<void> {
  const pipePath = process.env.IST_SUPERVISOR_PIPE || defaultPipePath()
  const useConptyDll = process.env.IST_SUPERVISOR_CONPTY_DLL === '1'
  const logFile = process.env.IST_SUPERVISOR_LOG

  const logStream = logFile ? fs.createWriteStream(logFile, { flags: 'a' }) : undefined
  const log = (line: string) => {
    const stamped = `${new Date().toISOString()} ${line}\n`
    process.stdout.write(stamped)
    logStream?.write(stamped)
  }

  log(`[daemon] starting pid=${process.pid} platform=${process.platform} node=${process.version}`)
  log(`[daemon] pipe=${pipePath} useConptyDll=${useConptyDll}`)

  const hostMode = process.env.IST_SUPERVISOR_HOST === '1'
  let exiting = false
  // eslint-disable-next-line prefer-const
  let server: PipeServer
  const exitProcess = async (why: string, code = 0) => {
    if (exiting) return
    exiting = true
    log(`[daemon] ${why} → exiting`)
    // Let the last responses / exit pushes reach clients, finish pending taskkills, then go.
    await new Promise((r) => setTimeout(r, 150))
    await server.close().catch(() => {})
    await supervisor.settled()
    if (logStream) logStream.end(() => process.exit(code))
    else process.exit(code)
  }

  const supervisor = new Supervisor({
    useConptyDll,
    onSessionEnd: (name, reason, exitCode) => {
      log(`[daemon] session ${name} ended (${reason}${exitCode !== undefined ? ` code=${exitCode}` : ''})`)
      if (hostMode && supervisor.size === 0) void exitProcess('host: session ended')
    },
  })
  server = new PipeServer({
    path: pipePath,
    supervisor,
    onLog: log,
    onRequestDone: (req, ok) => {
      if (hostMode && req.op === 'create' && !ok && supervisor.size === 0) void exitProcess('host: create failed', 1)
    },
    onShutdown: () => void exitProcess('shutdown op'),
  })

  try {
    await server.listen()
  } catch (e) {
    log(`[daemon] FATAL listen error: ${(e as Error).message}`)
    process.exit(1)
  }
  log(`[daemon] ready${hostMode ? ' (host mode)' : ''}`)

  if (hostMode) {
    const orphanMs = Number(process.env.IST_SUPERVISOR_HOST_ORPHAN_MS) || 30_000
    setTimeout(() => {
      if (supervisor.size === 0) void exitProcess(`host: no session after ${orphanMs}ms`)
    }, orphanMs).unref()
  }

  const shutdown = async (sig: string) => {
    await exitProcess(sig)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
}

void main()
