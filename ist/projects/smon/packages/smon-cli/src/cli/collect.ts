/**
 * `smon prompts collect` — READ-ONLY question-screen collector for ALL ist
 * sessions (managers, workers, anything under tmux ist--*, any CLI).
 *
 * Never approves, never sends keys, never notifies: it only stores waiting
 * screens via smon-core's PromptCapturer (source='collector', no decision
 * fields). Same-prompt captures by a `smon watch` daemon are deduplicated at
 * the store level across processes.
 *
 * Singleton (~/.ist/smon/collector.pid); registered as a `kind: collector`
 * instance so `smon status` shows it and `smon stop collector|<pid>` stops it.
 */

import { spawn } from 'child_process'
import { mkdirSync, openSync } from 'fs'
import { join } from 'path'
import { homedir, userInfo } from 'os'
import { getDetectionServer, getLoggedInUserId } from '@ist/connection-config'
import type { PromptCollector } from '@ist/smon-core'
import { loadPromptCore } from './promptCore.js'
import { loadSmonConfig } from './config.js'
import {
  resolvePromptCaptureEnabled,
  resolvePromptCaptureRawTail,
  promptCaptureDirOverride,
  buildPromptEnricher,
  checkConfigFile,
} from './promptCaptureWiring.js'
import { saveState, cleanupState, takeOwnLogFile } from '../state/index.js'
import { acquireCollectorLock, releaseCollectorLock, runningCollectorPid } from '../state/collectorLock.js'

const SERVER_ALIASES: Record<string, string> = {
  local: 'ws://localhost:3100/ws',
  remote: 'wss://api.ism.microwiseai.com',
}

export interface CollectOptions {
  daemon?: boolean
  interval?: string
  fallbackInterval?: string
  server?: string | boolean // commander: --no-server → false
  verbose?: boolean
}

/** Server: --server > config.defaultServer > connection-config; --no-server → none. */
export function resolveCollectorServer(opt: CollectOptions['server'], config = loadSmonConfig()): string | null {
  if (opt === false) return null
  const v = typeof opt === 'string' && opt ? opt : config.defaultServer
  if (v) return SERVER_ALIASES[v] || v
  try { return getDetectionServer() } catch { return null }
}

const CONFIG_RECHECK_MS = 30_000

export interface RunCollectorDeps {
  createCollector?: (o: ConstructorParameters<typeof PromptCollector>[0]) => Pick<PromptCollector, 'start' | 'stop' | 'stats'>
  log?: (m: string) => void
  onExit?: (code: number) => void
  installSignals?: boolean
}

/**
 * Run the collector in the foreground. Returns a stop function (tests).
 * Refuses to start when promptCapture is disabled or another collector runs.
 */
export async function runCollector(opts: CollectOptions, deps: RunCollectorDeps = {}): Promise<(() => Promise<void>) | null> {
  const ownLogFile = takeOwnLogFile()
  const log = deps.log ?? ((m: string) => console.log(`[${new Date().toISOString()}] ${m}`))
  const exit = deps.onExit ?? ((c: number) => process.exit(c))

  const warn = (m: string) => log(m)
  const cfgWarn = checkConfigFile()
  if (cfgWarn) warn(cfgWarn)
  const isEnabled = () => resolvePromptCaptureEnabled(undefined, loadSmonConfig())
  if (!resolvePromptCaptureEnabled(undefined, loadSmonConfig(), warn)) {
    log('promptCapture.enabled=false in config → collector not started (nothing would be stored)')
    exit(0)
    return null
  }

  const core = await loadPromptCore(undefined, warn)
  if (!core) {
    log('Error: prompt collector unavailable with the installed @ist/smon-core')
    exit(1)
    return null
  }

  const lock = acquireCollectorLock()
  if (!lock.ok) {
    log(
      lock.pid > 0
        ? `Error: a prompt collector is already running (PID ${lock.pid}). Stop it with: smon stop collector`
        : 'Error: another prompt collector is starting (collector lock busy) — retry in a few seconds'
    )
    exit(1)
    return null
  }

  const interval = parseInt(opts.interval ?? '1500', 10) || 1500
  const server = resolveCollectorServer(opts.server)
  const capturer = new core.PromptCapturer({
    dir: promptCaptureDirOverride(),
    source: 'collector',
    rawTail: resolvePromptCaptureRawTail(loadSmonConfig(), warn),
    // Metadata only (cliType/profile) — no request parsing / decision fields.
    enrich: buildPromptEnricher(),
    log: opts.verbose ? log : undefined,
  })

  // Config re-checked periodically: disabling it pauses storing without a restart.
  let enabled = true
  const recheck = setInterval(() => {
    const now = isEnabled()
    if (now !== enabled) log(`promptCapture.enabled changed → ${now ? 'resuming' : 'pausing'} capture`)
    enabled = now
  }, CONFIG_RECHECK_MS)
  recheck.unref?.()

  const collectorOpts: ConstructorParameters<typeof PromptCollector>[0] = {
    capturer: () => (enabled ? capturer : null),
    useServer: server !== null,
    serverUrl: server ?? undefined,
    userId: getLoggedInUserId() ?? userInfo().username,
    interval,
    fallbackInterval: parseInt(opts.fallbackInterval ?? '5000', 10) || 5000,
    log: opts.verbose ? log : (m) => { if (!m.includes('session added') && !m.includes('session ended')) log(m) },
  }
  const collector = deps.createCollector ? deps.createCollector(collectorOpts) : new core.PromptCollector(collectorOpts)

  saveState({ sessions: [], notifySession: '', interval, kind: 'collector', ...(ownLogFile ? { logFile: ownLogFile } : {}) })
  log(`smon prompt collector started (PID ${process.pid}) — read-only, all ist sessions`)
  log(`Server: ${server ?? 'none (tmux capture-pane fallback)'} · Store: ${capturer.store.dir}`)

  const statsTimer = setInterval(() => {
    const s = collector.stats
    log(`[stats] sessions=${s.sessions} server=${s.serverSessions} fallback=${s.fallbackSessions} captures=${s.captures} (fallback ${s.fallbackCaptures}) lastTick=${s.lastTickMs}ms`)
  }, 60_000)
  statsTimer.unref?.()

  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    clearInterval(recheck)
    clearInterval(statsTimer)
    try { collector.stop() } catch { /* ignore */ }
    try { await capturer.store.flush() } catch { /* ignore */ }
    try { cleanupState() } catch { /* ignore */ }
    releaseCollectorLock()
  }

  if (deps.installSignals !== false) {
    const shutdown = () => { log('Shutting down collector...'); void stop().then(() => exit(0)) }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  }

  try {
    await collector.start()
  } catch (e) {
    log(`Error: collector failed to start: ${(e as Error).message}`)
    await stop()
    exit(1)
    return null
  }
  return stop
}

/** Spawn the collector as a detached daemon (fails fast if one is running). */
export function spawnCollectorDaemon(opts: CollectOptions): void {
  const running = runningCollectorPid()
  if (running !== null) {
    console.error(`Error: a prompt collector is already running (PID ${running}). Stop it with: smon stop collector`)
    process.exit(1)
  }
  const args = ['prompts', 'collect']
  if (opts.interval && opts.interval !== '1500') args.push('-i', opts.interval)
  if (opts.fallbackInterval && opts.fallbackInterval !== '5000') args.push('--fallback-interval', opts.fallbackInterval)
  if (opts.server === false) args.push('--no-server')
  else if (typeof opts.server === 'string') args.push('--server', opts.server)
  if (opts.verbose) args.push('-v')

  const logDir = join(homedir(), '.ist', 'smon', 'logs')
  mkdirSync(logDir, { recursive: true })
  const logPath = join(logDir, `collector-${new Date().toISOString().replace(/[:.]/g, '-')}.log`)
  const fd = openSync(logPath, 'a')
  const child = spawn(process.execPath, [process.argv[1], ...args], { detached: true, stdio: ['ignore', fd, fd], env: { ...process.env, SMON_LOG_FILE: logPath } })
  child.unref()
  console.log(`smon prompt collector started in daemon mode (PID: ${child.pid})`)
  console.log(`Log: ${logPath}`)
  console.log('Use "smon status" to check, "smon stop collector" to terminate')
}
