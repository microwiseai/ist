/**
 * smon gatekeeper start|stop|status (passbook design §3, P3) — SHADOW ONLY.
 *
 *   smon gatekeeper start --shadow [-d] [--interval <ms>]
 *   smon gatekeeper stop
 *   smon gatekeeper status [--json]
 *
 * Shadow: watches every live ist session, records prompt windows and the gate
 * verdict in the ledger (~/.ist/smon/ledger), sends NOTHING to any session.
 * Active mode (the gatekeeper answering prompts) is not implemented: `start`
 * without --shadow is refused. Existing `smon watch` approval is untouched.
 * One process per machine (lock: ~/.ist/smon/gatekeeper.lock).
 */
import { spawn } from 'child_process'
import { mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { Command } from 'commander'
import { gatherCallerInfo, type CallerInfo } from './callerGuard.js'
import { passWriterFromCaller } from '../passbook/permission.js'
import { Gatekeeper, type GatekeeperDeps, type GatekeeperStats } from '../gatekeeper/core.js'
import { acquireLock, isLockLive, lockPath, readLock, statusPath, type LockDeps } from '../gatekeeper/lock.js'
import { loadRealDeps, type LoadResult } from '../gatekeeper/deps.js'
import { CliAllowWatcher, DEFAULT_ALERT_TO, type LedgerSink } from '../gatekeeper/cliAllowWatch.js'
import { realWatchFs, sendNotice } from '../gatekeeper/notify.js'
import { DEFAULT_CLI_ADAPTER } from '@ist/smon-approval'

/** What the gatekeeper loop needs from the CLI permission-config watch. */
export interface CliWatchLike {
  tick(): void
  stats: Record<string, number>
  files(): string[]
}

export interface GkResult { code: number; out: string[]; err: string[] }

export interface GkDeps extends LockDeps {
  caller?: CallerInfo
  log?: (m: string) => void
  loadDeps?: (o: { home?: string; log: (m: string) => void }) => Promise<LoadResult>
  /** Spawn the detached daemon; returns its pid. */
  spawnDaemon?: (args: string[], logFile: string) => number
  /** Signal registration (tests inject; default process.once). */
  onStop?: (fn: () => void) => void
  sleep?: (ms: number) => Promise<void>
  /** Stop after N ticks (tests). */
  maxTicks?: number
  kill?: (pid: number, sig: NodeJS.Signals) => void
  /** CLI permission-config watch factory (tests inject; default: real fs + imessenger send). */
  cliWatch?: (o: { ledger: LedgerSink; home: string; alertTo: string[]; scanRoots: string[]; log: (m: string) => void }) => CliWatchLike
}

export interface StartOptions {
  shadow?: boolean
  daemon?: boolean
  interval?: string
  /** commander --no-cli-watch → false */
  cliWatch?: boolean
  /** Comma-separated sessions for CLI-ALLOW-ADDED notices. */
  alertTo?: string
  /** Roots walked for <repo>/.claude/… files (repeatable). */
  scanRoot?: string[]
}

export function createDefaultCliWatch(o: { ledger: LedgerSink; home: string; alertTo: string[]; scanRoots: string[]; log: (m: string) => void }): CliWatchLike {
  return new CliAllowWatcher({
    patterns: DEFAULT_CLI_ADAPTER.permissionConfigPaths({ home: o.home }),
    scanRoots: o.scanRoots,
    alertTo: o.alertTo,
    fs: realWatchFs,
    ledger: o.ledger,
    send: sendNotice,
    log: o.log,
  })
}

export const ACTIVE_REFUSED =
  "Error: active mode is not implemented — the gatekeeper only runs with --shadow (records verdicts, sends nothing). Existing `smon watch` approval stays in charge."

function fail(code: number, ...err: string[]): GkResult {
  return { code, out: [], err }
}

function checkCaller(action: string, deps: GkDeps): GkResult | null {
  const w = passWriterFromCaller(deps.caller ?? gatherCallerInfo())
  if (w.writer) return null
  return fail(1, `Error: '${action}' refused — ${w.reason}.`, '  The gatekeeper is started / stopped from the owner terminal or a tda-manager session.')
}

function writeStatus(home: string, body: Record<string, unknown>): void {
  try {
    const p = statusPath(home)
    const tmp = `${p}.tmp.${process.pid}`
    writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n')
    renameSync(tmp, p)
  } catch { /* status is best-effort */ }
}

function defaultSpawn(args: string[], logFile: string): number {
  const fd = openSync(logFile, 'a')
  const child = spawn(process.execPath, [process.argv[1], ...args], { detached: true, stdio: ['ignore', fd, fd], env: process.env })
  child.unref()
  return child.pid ?? -1
}

export async function runGatekeeperStart(o: StartOptions, deps: GkDeps = {}): Promise<GkResult> {
  const home = deps.home ?? homedir()
  if (!o.shadow) return fail(1, ACTIVE_REFUSED)
  const denied = checkCaller('smon gatekeeper start', deps)
  if (denied) return denied
  const interval = Math.max(500, Number(o.interval ?? 3000) || 3000)
  const alertTo = (o.alertTo ?? DEFAULT_ALERT_TO.join(',')).split(',').map((s) => s.trim()).filter(Boolean)
  const scanRoots = o.scanRoot?.length ? o.scanRoot : [join(home, 'manager24')]
  const holder = readLock(home)
  if (isLockLive(holder, deps)) return fail(1, `Error: a gatekeeper is already running (pid ${holder!.pid}, ${holder!.mode}, since ${holder!.startedAt}).`)

  if (o.daemon) {
    const logDir = join(home, '.ist', 'smon', 'logs')
    mkdirSync(logDir, { recursive: true })
    const logFile = join(logDir, 'gatekeeper.log')
    const args = ['gatekeeper', 'start', '--shadow', '--interval', String(interval)]
    if (o.cliWatch === false) args.push('--no-cli-watch')
    if (o.alertTo !== undefined) args.push('--alert-to', o.alertTo)
    for (const r of o.scanRoot ?? []) args.push('--scan-root', r)
    const pid = (deps.spawnDaemon ?? defaultSpawn)(args, logFile)
    return { code: 0, out: [`Gatekeeper (shadow) starting in the background, pid ${pid}. Log: ${logFile}`, 'Check: smon gatekeeper status'], err: [] }
  }

  const log = deps.log ?? ((m: string) => console.log(m))
  const loaded = await (deps.loadDeps ?? loadRealDeps)({ home, log })
  if (!loaded.ok) {
    return fail(1,
      'Error: the gatekeeper needs newer smon packages — missing: ' + loaded.missing.join(', '),
      '  Required: @ist/smon-core >= 0.4.0 and @ist/smon-approval >= 0.6.0.')
  }
  const lock = acquireLock('shadow', deps)
  if (!lock.ok) return fail(1, `Error: ${lock.reason}.`)
  const gk = new Gatekeeper(loaded.deps)
  const cli: CliWatchLike | null = o.cliWatch === false
    ? null
    : (deps.cliWatch ?? createDefaultCliWatch)({ ledger: loaded.deps.ledger, home, alertTo, scanRoots, log })
  const startedAt = lock.info.startedAt
  const status = (state: string) => writeStatus(home, {
    state, mode: 'shadow', pid: lock.info.pid, startedAt, intervalMs: interval, ledgerDir: loaded.ledgerDir,
    openEpisodes: gk.openEpisodes(), ledgerDropped: loaded.deps.ledger.dropped ?? 0, ...gk.stats,
    cliWatch: cli ? { ...cli.stats, alertTo, scanRoots } : null,
  })
  log(`[gatekeeper] shadow mode, pid ${lock.info.pid}, every ${interval} ms — ledger: ${loaded.ledgerDir} (no input is ever sent)`)
  let stopping = false
  const onStop = deps.onStop ?? ((fn: () => void) => { process.once('SIGTERM', fn); process.once('SIGINT', fn) })
  onStop(() => { stopping = true })
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  try {
    while (!stopping) {
      await gk.tick()
      cli?.tick() // throttles itself (poll 15 s, rescan 10 min); never throws
      status('running')
      if (deps.maxTicks !== undefined && gk.stats.ticks >= deps.maxTicks) break
      if (!stopping) await sleep(interval)
    }
  } finally {
    await gk.shutdown()
    status('stopped')
    lock.release()
  }
  return { code: 0, out: [`[gatekeeper] stopped after ${gk.stats.ticks} tick(s): ${gk.stats.opened} episode(s) recorded.`], err: [] }
}

export function runGatekeeperStop(deps: GkDeps = {}): GkResult {
  const home = deps.home ?? homedir()
  const denied = checkCaller('smon gatekeeper stop', deps)
  if (denied) return denied
  const holder = readLock(home)
  if (!holder) return { code: 0, out: ['Gatekeeper is not running.'], err: [] }
  if (!isLockLive(holder, deps)) {
    try { unlinkSync(lockPath(home)) } catch { /* gone */ }
    return { code: 0, out: [`Gatekeeper is not running (removed a stale lock of pid ${holder.pid}).`], err: [] }
  }
  try {
    (deps.kill ?? ((pid, sig) => process.kill(pid, sig)))(holder.pid, 'SIGTERM')
  } catch (e) {
    return fail(1, `Error: could not signal pid ${holder.pid}: ${e instanceof Error ? e.message : String(e)}`)
  }
  return { code: 0, out: [`Sent SIGTERM to the gatekeeper (pid ${holder.pid}); it closes open episodes and releases the lock.`], err: [] }
}

export function runGatekeeperStatus(o: { json?: boolean }, deps: GkDeps = {}): GkResult {
  const home = deps.home ?? homedir()
  const holder = readLock(home)
  const live = isLockLive(holder, deps)
  let st: (Partial<GatekeeperStats> & Record<string, unknown>) | null = null
  try { if (existsSync(statusPath(home))) st = JSON.parse(readFileSync(statusPath(home), 'utf-8')) } catch { st = null }
  const body = {
    running: live,
    ...(holder ? { lock: holder } : {}),
    ...(holder && !live ? { staleLock: true } : {}),
    ...(st ? { status: st } : {}),
  }
  if (o.json) return { code: 0, out: [JSON.stringify(body, null, 2)], err: [] }
  const out: string[] = []
  if (live) out.push(`Gatekeeper: running (shadow) — pid ${holder!.pid}, since ${holder!.startedAt}`)
  else out.push(holder ? `Gatekeeper: not running (stale lock of pid ${holder.pid})` : 'Gatekeeper: not running')
  if (st) {
    const v = (st.verdicts ?? {}) as Record<string, number>
    out.push(`  last tick: ${st.lastTickAt ?? '-'} (${st.state ?? '?'}) · ticks ${st.ticks ?? 0} · sessions ${st.sessions ?? 0} · waiting ${st.waiting ?? 0}`)
    out.push(`  episodes: opened ${st.opened ?? 0}, closed ${st.closed ?? 0} · verdicts pass ${v.pass ?? 0} / hold ${v.hold ?? 0} / block ${v.block ?? 0} / none ${v.none ?? 0} / cannot-judge ${v['cannot-judge'] ?? 0}`)
    out.push(`  errors ${st.errors ?? 0} · ledger dropped ${st.ledgerDropped ?? 0} · ledger ${st.ledgerDir ?? '-'}`)
    const cw = st.cliWatch as { files?: number; alerts?: number; notifyFailures?: number; alertTo?: string[] } | null | undefined
    if (cw) out.push(`  CLI permission files watched ${cw.files ?? 0} · additions alerted ${cw.alerts ?? 0} · notice failures ${cw.notifyFailures ?? 0} · to ${(cw.alertTo ?? []).join(', ')}`)
    else if (cw === null) out.push('  CLI permission-file watch: off')
  }
  return { code: 0, out, err: [] }
}

function emit(r: GkResult): void {
  for (const l of r.out) console.log(l)
  for (const l of r.err) console.error(l)
  if (r.code !== 0) process.exit(r.code)
}

export function registerGatekeeperCommand(program: Command): void {
  const gk = program
    .command('gatekeeper')
    .description('Resident approver for every live ist session — shadow mode only for now (records verdicts in the ledger, sends nothing)')

  gk.command('start')
    .description('Start the gatekeeper (requires --shadow; active mode is not implemented)')
    .option('--shadow', 'Record prompt windows and gate verdicts only; never send input')
    .option('-d, --daemon', 'Run in the background (log: ~/.ist/smon/logs/gatekeeper.log)', false)
    .option('--interval <ms>', 'Poll interval', '3000')
    .option('--no-cli-watch', "Do not watch the CLIs' own permission files for new entries")
    .option('--alert-to <sessions>', 'Comma-separated sessions notified of CLI-ALLOW-ADDED', DEFAULT_ALERT_TO.join(','))
    .option('--scan-root <dir>', 'Root searched for <repo>/.claude/settings*.json (repeatable; default ~/manager24)', (v: string, prev: string[] = []) => [...prev, v])
    .action(async (o: StartOptions) => emit(await runGatekeeperStart(o)))

  gk.command('stop')
    .description('Stop the running gatekeeper')
    .action(() => emit(runGatekeeperStop()))

  gk.command('status')
    .description('Show whether the gatekeeper runs, and its last tick counters')
    .option('--json', 'Structured JSON output', false)
    .action((o: { json?: boolean }) => emit(runGatekeeperStatus(o)))
}

export type { GatekeeperDeps }
