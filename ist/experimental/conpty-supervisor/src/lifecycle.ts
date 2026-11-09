/**
 * Supervisor lifecycle helpers (W-A A3, design §2.1/§2.4): exit codes, idle setting, single instance.
 *
 * A "lock" is a listening pipe/socket: the OS releases a named pipe when its owner dies, so a crashed
 * holder never leaves a stale lock on win32. POSIX unix sockets DO leave a file behind; a path that
 * refuses connections is stale and is reclaimed.
 */
import net from 'node:net'
import fs from 'node:fs'

/** Router / watchdog exit codes. The watchdog stops on DONE and ALREADY_RUNNING, respawns otherwise. */
export const EXIT_CODES = {
  /** Finished on purpose (shutdown{scope:'all'}, idle exit). The watchdog exits too. */
  DONE: 0,
  /** Another router already owns the control pipe (listen EADDRINUSE). The watchdog exits too. */
  ALREADY_RUNNING: 75,
  /** shutdown{scope:'control'}: control plane only, the watchdog brings up a fresh router. */
  RESTART: 76,
} as const

/** Default idle exit (D3): minutes with 0 sessions. */
export const DEFAULT_IDLE_MIN = 30

/** IST_SUPERVISOR_IDLE_MIN → ms. Unset/empty → 30 min, 0 → never (0), invalid → default (logged). */
export function idleMsFromEnv(v: string | undefined, log: (l: string) => void = () => {}): number {
  if (v === undefined || v.trim() === '') return DEFAULT_IDLE_MIN * 60_000
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0) {
    log(`[supervisor] IST_SUPERVISOR_IDLE_MIN=${JSON.stringify(v)} is not a number >= 0 → default ${DEFAULT_IDLE_MIN}`)
    return DEFAULT_IDLE_MIN * 60_000
  }
  return Math.round(n * 60_000)
}

/** Lock pipe path paired with a control pipe (`<pipe>-wd`). */
export function watchdogLockPath(controlPipe: string): string {
  return `${controlPipe}-wd`
}

/** True when something accepts connections on `path`. */
export function isListening(path: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(path)
    const done = (v: boolean) => {
      clearTimeout(t)
      s.removeAllListeners()
      s.on('error', () => {})
      s.destroy()
      resolve(v)
    }
    const t = setTimeout(() => done(false), timeoutMs)
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
  })
}

/**
 * Listen on `path` with `server`. Another live listener → rejects with code EADDRINUSE.
 * POSIX: a stale socket file (nobody accepts) is removed first; a live one is never stolen.
 */
export async function listenExclusive(server: net.Server, path: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform !== 'win32' && fs.existsSync(path)) {
    if (await isListening(path)) throw Object.assign(new Error(`listen EADDRINUSE: ${path} (another instance is listening)`), { code: 'EADDRINUSE' })
    try {
      fs.unlinkSync(path)
    } catch {
      /* raced away */
    }
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

/** Hold a single-instance lock. Resolves with the holding server, or null when another holder exists. */
export async function acquireLock(path: string, platform: NodeJS.Platform = process.platform): Promise<net.Server | null> {
  const server = net.createServer((s) => s.destroy())
  try {
    await listenExclusive(server, path, platform)
    return server
  } catch (e) {
    server.close()
    if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') return null
    throw e
  }
}

/** Release a lock from acquireLock (removes the POSIX socket file). */
export async function releaseLock(server: net.Server, path: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  await new Promise<void>((r) => server.close(() => r()))
  if (platform !== 'win32') {
    try {
      fs.unlinkSync(path)
    } catch {
      /* already gone */
    }
  }
}

/**
 * Env keys never passed to a supervisor daemon (watchdog → router → host). A VS Code "smart"
 * terminal sets NODE_OPTIONS=--require <js-debug bootloader> (+ VSCODE_INSPECTOR_OPTIONS); a chain
 * first started there inherited it, and once VS Code removed that file every host spawn failed
 * (win-attach-poc 0c0269e). Session env is unaffected: clients send the session env at create.
 */
export const DAEMON_ENV_STRIP = ['NODE_OPTIONS', 'VSCODE_INSPECTOR_OPTIONS'] as const

/** Copy of `env` for spawning a daemon: DAEMON_ENV_STRIP keys removed (case-insensitive, for win32). */
export function daemonSpawnEnv(env: NodeJS.ProcessEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const strip = new Set<string>(DAEMON_ENV_STRIP.map((k) => k.toUpperCase()))
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(env)) if (!strip.has(k.toUpperCase())) out[k] = v
  return Object.assign(out, extra)
}
