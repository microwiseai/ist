#!/usr/bin/env node
/**
 * watchdog-daemon entry (R4 method B) — the top-level survivor that ConPtyBackend spawns DETACHED
 * on win32. It boots the router-daemon and RESPAWNS it if it dies, so a router crash self-heals and
 * (via the persistent registry) reattaches surviving sessions instead of losing them.
 *
 * Single instance (W-A A3, §2.1): the watchdog first listens on the lock pipe `<control pipe>-wd`.
 * If another watchdog holds it, this one exits 0 at once (two consumers starting together no longer
 * leave two watchdogs fighting over the control pipe). Router exit codes (EXIT_CODES): 0 done and
 * 75 another router → the watchdog exits 0 as well; anything else → respawn with backoff.
 *
 * Spawn DETACHED under native win32 node. Env (IST_SUPERVISOR_PIPE / _LOG / _REGISTRY / _CONPTY_DLL /
 * _IDLE_MIN) is forwarded to the router; IST_SUPERVISOR_LOG also receives the watchdog's lines.
 */
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Watchdog, type SpawnedTarget } from './Watchdog.js'
import { acquireLock, releaseLock, watchdogLockPath, daemonSpawnEnv } from './lifecycle.js'
import { defaultPipePath } from './protocol.js'

const ROUTER_JS = fileURLToPath(new URL('./router-daemon.js', import.meta.url))
const logFile = process.env.IST_SUPERVISOR_LOG
const log = (l: string) => {
  const s = `${new Date().toISOString()} ${l}\n`
  process.stdout.write(s)
  if (logFile) {
    try {
      fs.appendFileSync(logFile, s)
    } catch {
      /* logging must not kill the watchdog */
    }
  }
}

function spawnRouter(): SpawnedTarget {
  const child = spawn(process.execPath, [ROUTER_JS], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: daemonSpawnEnv(process.env), // no NODE_OPTIONS / VSCODE_INSPECTOR_OPTIONS
  })
  child.unref()
  return { pid: child.pid ?? -1, onExit: (cb) => void child.once('exit', (code) => cb(code)) }
}

async function main(): Promise<void> {
  const lockPath = watchdogLockPath(process.env.IST_SUPERVISOR_PIPE || defaultPipePath())
  const lock = await acquireLock(lockPath)
  if (!lock) {
    log(`[watchdog] another watchdog holds ${lockPath} → exiting`)
    process.exit(0)
  }
  const bye = async (code: number) => {
    wd.stop()
    await releaseLock(lock, lockPath).catch(() => {})
    process.exit(code)
  }
  const wd = new Watchdog({
    spawn: spawnRouter,
    intervalMs: 1000,
    onLog: log,
    onDone: () => void bye(0),
  })
  wd.start()

  // Keep the watchdog process itself resident (its probe timer is unref'd).
  setInterval(() => {}, 1 << 30)
  process.on('SIGINT', () => void bye(0))
  process.on('SIGTERM', () => void bye(0))
}

void main()
