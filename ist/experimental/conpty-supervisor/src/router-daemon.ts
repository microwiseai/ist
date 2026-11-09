#!/usr/bin/env node
/**
 * router-daemon entry — the win32 survival control plane (R4). Boots a Router on the control pipe.
 * Each session becomes a DETACHED host process = the EXISTING daemon.js bound to a per-session pipe
 * (Supervisor+PipeServer, one pty). The router routes ops + persists the registry + reattaches on
 * boot. Sessions therefore survive router death; a watchdog respawns the router → it reattaches.
 *
 * Spawn this DETACHED under native win32 node (ConPTY). On Linux it also runs (unix sockets) — used
 * by the integration test.
 *
 * Env:
 *   IST_SUPERVISOR_PIPE  — control pipe override
 *   IST_SUPERVISOR_LOG   — append log file
 *   IST_SUPERVISOR_REGISTRY — registry file override (default %LOCALAPPDATA%\ist\supervisor\sessions.json)
 *   IST_SUPERVISOR_IDLE_MIN — exit after this many minutes with 0 sessions (default 30, 0 = never)
 *
 * Exit codes (EXIT_CODES): 0 done (shutdown all / idle) · 75 another router owns the pipe ·
 * 76 control-plane restart (shutdown control, SIGINT/SIGTERM) · 1 other fatal listen error.
 */
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Router, type HostSpawnOpts } from './Router.js'
import { defaultIsAlive } from './Watchdog.js'
import { protectPipeIfElevated } from './pipeAcl.js'
import { SessionRegistry, FileRegistryStore, defaultRegistryPath } from './SessionRegistry.js'
import { defaultPipePath } from './protocol.js'
import { EXIT_CODES, idleMsFromEnv, daemonSpawnEnv } from './lifecycle.js'

const DAEMON_JS = fileURLToPath(new URL('./daemon.js', import.meta.url))

/** Production host spawner: launch the existing daemon.js DETACHED, bound to the per-session pipe. */
async function spawnHost(_name: string, pipe: string, _opts: HostSpawnOpts): Promise<{ hostPid: number }> {
  const child = spawn(process.execPath, [DAEMON_JS], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    // HOST mode (0.5): the host exits when its session ends / its create fails / it is orphaned.
    // no NODE_OPTIONS / VSCODE_INSPECTOR_OPTIONS (daemonSpawnEnv); the session env comes with create
    env: daemonSpawnEnv(process.env, { IST_SUPERVISOR_PIPE: pipe, IST_SUPERVISOR_HOST: '1' }),
  })
  child.unref()
  return { hostPid: child.pid ?? -1 }
}

async function main(): Promise<void> {
  const pipePath = process.env.IST_SUPERVISOR_PIPE || defaultPipePath()
  const registryFile = process.env.IST_SUPERVISOR_REGISTRY || defaultRegistryPath()
  const logFile = process.env.IST_SUPERVISOR_LOG
  const logStream = logFile ? fs.createWriteStream(logFile, { flags: 'a' }) : undefined
  const log = (line: string) => {
    const s = `${new Date().toISOString()} ${line}\n`
    process.stdout.write(s)
    logStream?.write(s)
  }

  log(`[router-daemon] pid=${process.pid} platform=${process.platform} pipe=${pipePath} registry=${registryFile}`)

  const idleMs = idleMsFromEnv(process.env.IST_SUPERVISOR_IDLE_MIN, log)
  const exit = (code: number) => {
    log(`[router-daemon] exit ${code}`)
    if (logStream) logStream.end(() => process.exit(code))
    else process.exit(code)
  }

  const registry = new SessionRegistry(new FileRegistryStore(registryFile))
  const router = new Router({
    path: pipePath,
    registry,
    // host pipes default to `<control pipe>-sess-<name>-<nonce>` (0.5, E4)
    spawnHost,
    isHostAlive: defaultIsAlive,
    killHost: (pid) => process.kill(pid),
    onLog: log,
    idleMs,
    onExit: exit,
  })

  try {
    await router.listen()
  } catch (e) {
    const inUse = (e as NodeJS.ErrnoException).code === 'EADDRINUSE'
    log(`[router-daemon] ${inUse ? 'another router owns the pipe' : 'FATAL listen error'}: ${(e as Error).message}`)
    exit(inUse ? EXIT_CODES.ALREADY_RUNNING : 1)
    return
  }
  log('[router-daemon] ready')

  // F1/F7: a High-integrity router (SSH / elevated start) opens its control pipe to the current user's
  // Medium desktop clients (current-user DACL + Medium label); a Medium router does nothing.
  void protectPipeIfElevated(pipePath).then((r) => log(`[router-daemon] control pipe security: ${r}`))

  // A signal is not a deliberate "stop everything": close the control plane, let the watchdog respawn.
  const shutdown = async (sig: string) => {
    log(`[router-daemon] ${sig} → closing control plane (hosts survive)`)
    await router.close({ keepHosts: true })
    exit(EXIT_CODES.RESTART)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
}

void main()
