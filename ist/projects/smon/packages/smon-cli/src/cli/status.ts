/**
 * status command - Show running smon instances
 */

import { Command } from 'commander'
import {
  listRunningInstances,
  readInstanceEntries,
  explicitSessions,
  SMON_SAFETY_FEATURES,
  type SmonState,
  type SmonStateEntry,
} from '../state/index.js'
import { readNotifyOnlyMarker } from './notifyOnly.js'
import { expandPattern } from './sessionPatterns.js'
import { excludeSession } from './roles.js'
import {
  readLiveFiles,
  computeUnwatched,
  formatLiveSession,
  formatDuration,
  readStateManager,
  dedupeLiveSessions,
  isPreMergeLiveFile,
  type MergedLiveSession,
  type LiveFileEntry,
  type LiveStatusDeps,
  type UnwatchedSession,
} from './liveStatus.js'
import {
  readApproverTrust,
  formatApproverTrust,
  listApproverPanes,
  findStaleApprovers,
  APPROVER_SETUP_COMMAND,
  type ApproverTrust,
  type ApproverPane,
  type StaleApprover,
} from './approverTrust.js'
import { loadSmonConfig, resolveStuckThresholds } from './config.js'
import { classifyStuck, formatStuckLines, type StuckReport } from './stuckStatus.js'

/** Bump on any breaking change to the `smon status --json` shape. */
export const STATUS_JSON_SCHEMA_VERSION = 1

export interface StatusJsonInstance {
  pid: number
  /** Process exists (`kill(pid, 0)`). false ⇒ stale entry (daemon died without cleanup). */
  alive: boolean
  /** State file this entry was read from. */
  stateFile: string
  /** Set when the state file is corrupt; every other field is then null / empty. */
  error: string | null
  kind: 'watch' | 'collector' | null
  /** Original session arguments (patterns kept as given, e.g. 'dash-mgr-*'). */
  sessions: string[]
  /** Session names this daemon watches now: recorded sessions + current pattern matches
   *  (same expander + notify-target exclusion as `smon watch`). Empty for a collector (it reads all sessions). */
  resolvedSessions: string[]
  /** Notify (manager) session; null = none (role approve / collector). */
  notify: string | null
  /** Structured roles; null for a legacy daemon (no roles recorded ⇒ every session runs as `both`). */
  roles: { primary: 'both' | 'notify' | null; primarySessions: string[]; approve: string[] } | null
  selfWatch: { session: string; status: 'active' | 'standby' } | null
  intervalMs: number | null
  mode: 'normal' | 'notify-only' | null
  /** Where daemon-level notify-only came from ('cli' | 'config'); null when normal. */
  notifyOnlySource: 'cli' | 'config' | null
  /** Strategy the daemon applies; null for a collector or a legacy daemon that did not record it. */
  strategy: string | null
  /** explicit (-s given) | config-default (config.json at daemon start) | built-in-default; null = unknown (legacy / collector). */
  strategySource: 'explicit' | 'config-default' | 'built-in-default' | null
  /** Live per-session notify-only markers among resolvedSessions. */
  notifyOnlyMarkers: { marked: string[]; optedOut: string[]; unreadable: { session: string; error: string }[] }
  startedAt: string | null
  startedAtMs: number | null
  uptimeMs: number | null
  logPath: string | null
  version: string | null
  /** Safety features the daemon does NOT enforce (non-empty ⇒ legacy daemon; [] for a collector). */
  missingSafetyFeatures: string[]
  startedBy: string | null
  /**
   * Watch registrations (pattern-based live watch, smon-cli >= 0.11): patterns with
   * their registration time and the running sessions each one brought in; explicit
   * (one-shot) entries still registered. null = legacy daemon / collector.
   */
  watch: StatusJsonWatch | null
  /**
   * Live per-session state (smon-core >= 0.4.2 live file ~/.ist/smon/live/<pid>.json,
   * joined by pid). null = no live file (older smon-core daemon, or a collector).
   */
  live: StatusJsonLive | null
}

export interface StatusJsonWatch {
  patterns: { pattern: string; registeredAt: string; registeredAtMs: number; sessions: string[] }[]
  /** watching=false: registered but another daemon holds the session for now (earlier registration). */
  explicit: { session: string; registeredAt: string; registeredAtMs: number; watching: boolean }[]
}

/** Status view of a daemon's watch registrations (null = legacy daemon). Pure. */
export function watchToJson(st: Pick<SmonState, 'entries'>): StatusJsonWatch | null {
  const e = st.entries
  if (!e) return null
  const iso = (ms: number) => { try { return new Date(ms).toISOString() } catch { return '' } }
  return {
    patterns: (e.patterns ?? []).map((p) => ({ pattern: p.pattern, registeredAt: iso(p.registeredAt), registeredAtMs: p.registeredAt, sessions: [...(p.sessions ?? [])] })),
    explicit: (e.explicit ?? []).map((x) => ({ session: x.session, registeredAt: iso(x.registeredAt), registeredAtMs: x.registeredAt, watching: x.watching === true })),
  }
}

/** Text lines for a daemon's watch registrations (none for a legacy daemon). Pure. */
export function formatWatchLines(st: Pick<SmonState, 'entries'>): string[] {
  const w = watchToJson(st)
  if (!w) return []
  const when = (ms: number) => new Date(ms).toLocaleString()
  const out: string[] = []
  for (const p of w.patterns) {
    out.push(`  Pattern:  '${p.pattern}' (registered ${when(p.registeredAtMs)}) → ${p.sessions.length > 0 ? p.sessions.join(', ') : '(no running match owned by this daemon)'}`)
  }
  for (const x of w.explicit) {
    out.push(`  Explicit: ${x.session} (registered ${when(x.registeredAtMs)}) — ${x.watching ? 'watching (one-shot: removed when it stops)' : 'standby (held by an earlier registration)'}`)
  }
  return out
}

export interface StatusJsonLive {
  file: string
  /** pid alive and lastUpdated within LIVE_STALE_AFTER_MS (30 s). Stale sessions are last-known values. */
  fresh: boolean
  staleReason: string | null
  lastUpdated: number | null
  /**
   * LiveSessionState v1 as written by the daemon (state, waitingStatus, escalation,
   * judgmentTarget … in full), ONE entry per session; `roles` = every role the
   * process watches it under (primary | self-watch | approve).
   */
  sessions: MergedLiveSession[]
  /** File from smon-core < 0.4.3 (no role field): one monitor may have overwritten the others. */
  preMerge: boolean
  /**
   * Sessions counted as watched from the daemon's own state although the file
   * does not list them: its active self-watch, and (preMerge file) every session it watches.
   */
  watchedPerState: string[]
}

export interface StatusJson {
  schemaVersion: number
  generatedAt: string
  /** `smon status -n <manager>` filter; null = all. */
  filter: { manager: string | null }
  instances: StatusJsonInstance[]
  /** Live files whose pid has no smon-cli state entry (still counted as watching). */
  unmatchedLive: StatusJsonLive[]
  /** Running sessions with a manager that no fresh live file lists, by manager; waiting ones carry their screen. */
  unwatched: UnwatchedSession[]
  /** sbot approver one-time setup (read-only check). */
  sbotApprover: {
    trusted: boolean | null
    workspace: string
    setupCommand: string
    /** Approver sessions running outside the approver folder (started by sbot < 2.6.5) — restart them. */
    staleApprovers: StaleApprover[]
  }
  /**
   * Only with `--stuck`: waiting sessions classified as orphaned / undelivered-escalation /
   * stuck-judging / abandoned, derived from the fields above (thresholds from config).
   */
  stuck?: StuckReport
}

/** Injectable I/O for status (tests replace it; defaults read the real system). */
export interface StatusDeps {
  readLive: (now: number) => LiveFileEntry[]
  live: LiveStatusDeps
  approverTrust: () => ApproverTrust
  approverPanes: () => ApproverPane[]
}

async function loadCore() {
  return import('@ist/smon-core')
}

export const statusDeps: StatusDeps = {
  readLive: (now) => readLiveFiles(undefined, now),
  live: {
    listSessions: async () => (await loadCore()).listIstSessions(),
    managerOf: readStateManager,
    capture: async (s) => (await loadCore()).capturePane(s),
    isLivePrompt: (screen) => liveMatcher(screen),
  },
  approverTrust: () => readApproverTrust(),
  approverPanes: () => listApproverPanes(),
}

let livePromptFn: ((screen: string) => boolean) | null = null
function liveMatcher(screen: string): boolean {
  return livePromptFn ? livePromptFn(screen) : false
}
async function ensureLiveMatcher(): Promise<void> {
  if (livePromptFn) return
  try { livePromptFn = (await loadCore()).isLivePromptScreen } catch { livePromptFn = () => false }
}

/** Live per-session notify-only markers (shared by text and JSON output). */
function collectMarkers(sessions: string[]): StatusJsonInstance['notifyOnlyMarkers'] {
  const marked: string[] = []
  const optedOut: string[] = []
  const unreadable: { session: string; error: string }[] = []
  for (const s of sessions) {
    const m = readNotifyOnlyMarker(s)
    if (m.value === true) marked.push(s)
    else if (m.value === false) optedOut.push(s)
    else if (m.error) unreadable.push({ session: s, error: m.error })
  }
  return { marked, optedOut, unreadable }
}

/** Sessions a daemon watches now: recorded list + current matches of its wildcard patterns
 *  (the monitor only ever adds pattern matches, so recorded ones are still watched). */
export function resolveSessions(inst: Pick<SmonState, 'sessions' | 'patterns' | 'notifySession' | 'entries'>): string[] {
  // A current daemon records exactly what it watches (live pattern watch) — no expansion.
  if (inst.entries) return [...new Set(inst.sessions)]
  const expand = excludeSession(expandPattern, inst.notifySession || undefined)
  const dynamic = (inst.patterns ?? []).filter((p) => p.includes('*')).flatMap((p) => expand(p))
  return [...new Set([...inst.sessions, ...dynamic])]
}

function entryToJson(entry: SmonStateEntry, now: number): StatusJsonInstance {
  const base: StatusJsonInstance = {
    pid: entry.pid, alive: entry.alive, stateFile: entry.file, error: entry.error ?? null,
    kind: null, sessions: [], resolvedSessions: [], notify: null, roles: null, selfWatch: null,
    intervalMs: null, mode: null, notifyOnlySource: null, strategy: null, strategySource: null,
    notifyOnlyMarkers: { marked: [], optedOut: [], unreadable: [] },
    startedAt: null, startedAtMs: null, uptimeMs: null, logPath: null, version: null,
    missingSafetyFeatures: [], startedBy: null, watch: null, live: null,
  }
  const st = entry.state
  if (!st) return base
  const kind = st.kind ?? 'watch'
  const sessions = Array.isArray(st.sessions) ? st.sessions : []
  const inst = { ...st, sessions }
  const resolved = kind === 'collector' ? [] : resolveSessions(inst)
  const r = st.roles
  const self = r?.selfWatch?.status === 'active' ? r.selfWatch.session : undefined
  const startedAtMs = typeof st.startedAt === 'number' ? st.startedAt : null
  return {
    ...base,
    kind,
    sessions: kind === 'collector'
      ? []
      : st.entries
        ? [...st.entries.explicit.map((x) => x.session), ...st.entries.patterns.map((p) => p.pattern)]
        : (st.patterns ?? explicitSessions(inst)),
    resolvedSessions: resolved,
    notify: st.notifySession || null,
    roles: r
      ? {
          primary: r.primary,
          primarySessions: resolved.filter((s) => !r.approve.includes(s) && s !== self),
          approve: [...r.approve],
        }
      : null,
    selfWatch: r?.selfWatch ? { ...r.selfWatch } : null,
    intervalMs: typeof st.interval === 'number' ? st.interval : null,
    mode: kind === 'collector' ? null : st.notifyOnly ? 'notify-only' : 'normal',
    notifyOnlySource: st.notifyOnly || null,
    strategy: kind === 'collector' ? null : (typeof st.strategy === 'string' ? st.strategy : null),
    strategySource: kind === 'collector' ? null : (st.strategySource ?? null),
    notifyOnlyMarkers: collectMarkers(resolved),
    startedAt: startedAtMs !== null ? new Date(startedAtMs).toISOString() : null,
    startedAtMs,
    uptimeMs: startedAtMs !== null && entry.alive ? Math.max(0, now - startedAtMs) : null,
    logPath: st.logFile ?? null,
    version: st.version ?? null,
    missingSafetyFeatures: kind === 'collector' ? [] : SMON_SAFETY_FEATURES.filter((f) => !(st.features ?? []).includes(f)),
    startedBy: st.startedBy ?? null,
    watch: kind === 'collector' ? null : watchToJson(st),
  }
}

function liveToJson(l: LiveFileEntry, inst?: Pick<StatusJsonInstance, 'alive' | 'kind' | 'resolvedSessions' | 'selfWatch'>): StatusJsonLive {
  const sessions = dedupeLiveSessions(l.sessions)
  const preMerge = isPreMergeLiveFile(l.sessions as Array<{ role?: unknown }>)
  const listed = new Set(sessions.map((x) => x.session))
  const fromState: string[] = []
  if (l.fresh && inst && inst.alive && inst.kind === 'watch') {
    // The daemon holds the self-watch lock → it watches the manager (live file or not).
    if (inst.selfWatch?.status === 'active') fromState.push(inst.selfWatch.session)
    if (preMerge) fromState.push(...inst.resolvedSessions)
  }
  const watchedPerState = [...new Set(fromState)].filter((x) => !listed.has(x))
  return { file: l.file, fresh: l.fresh, staleReason: l.staleReason, lastUpdated: l.lastUpdated, sessions, preMerge, watchedPerState }
}

/** Does this daemon belong to manager `m` (its notify target, or the manager it self-watches)? Pure. */
export function instanceForManager(i: Pick<StatusJsonInstance, 'notify' | 'selfWatch' | 'kind'>, m: string): boolean {
  return i.kind !== 'collector' && (i.notify === m || i.selfWatch?.session === m)
}

/**
 * Status report (`smon status [--json] [-n <manager>]`). Read-only: dead-PID
 * and corrupt state files are reported (alive:false / error) instead of being
 * cleaned up, so consumers can show orphaned smon entries.
 */
export async function buildStatusJson(
  opts: { now?: number; manager?: string } = {},
  deps: StatusDeps = statusDeps,
): Promise<StatusJson> {
  const now = opts.now ?? Date.now()
  const manager = opts.manager?.trim() || undefined
  await ensureLiveMatcher()
  const liveFiles = (() => { try { return deps.readLive(now) } catch { return [] } })()
  const liveByPid = new Map(liveFiles.map((l) => [l.pid, l]))
  const all = readInstanceEntries()
    .map((e) => {
      const j = entryToJson(e, now)
      const l = liveByPid.get(e.pid)
      return { ...j, live: l ? liveToJson(l, j) : null }
    })
    .sort((a, b) => a.pid - b.pid)
  const statePids = new Set(all.map((i) => i.pid))
  const watched = new Set<string>()
  for (const l of liveFiles) if (l.fresh) for (const s of l.sessions) watched.add(s.session)
  for (const i of all) if (i.live?.fresh) for (const x of i.live.watchedPerState) watched.add(x)
  // Running daemons without a fresh live file: annotate the sessions they list.
  const withoutLive = new Map<number, string[]>()
  for (const i of all) {
    if (i.alive && i.kind === 'watch' && !(i.live?.fresh)) {
      withoutLive.set(i.pid, [...i.resolvedSessions, ...(i.selfWatch?.status === 'active' ? [i.selfWatch.session] : [])])
    }
  }
  const unwatched = await computeUnwatched(watched, withoutLive, deps.live, manager)
  const trust = (() => { try { return deps.approverTrust() } catch { return { trusted: null, workspace: '' } } })()
  const panes = (() => { try { return deps.approverPanes() } catch { return [] } })()
  return {
    schemaVersion: STATUS_JSON_SCHEMA_VERSION,
    generatedAt: new Date(now).toISOString(),
    filter: { manager: manager ?? null },
    instances: manager ? all.filter((i) => instanceForManager(i, manager)) : all,
    unmatchedLive: manager ? [] : liveFiles.filter((l) => !statePids.has(l.pid)).map((l) => liveToJson(l)),
    unwatched,
    sbotApprover: {
      trusted: trust.trusted,
      workspace: trust.workspace,
      setupCommand: APPROVER_SETUP_COMMAND,
      staleApprovers: findStaleApprovers(panes, trust.workspace).filter((a) => !manager || approverForManager(a.tmuxSession, manager, deps.live.managerOf)),
    },
  }
}

/**
 * Does approver tmux session `ist--sbot-<x>-approver` serve manager `m`?
 * x is the session it judges for: m itself, a session whose isesh manager is m,
 * or (no state) a `m-` name prefix.
 */
export function approverForManager(tmuxSession: string, m: string, managerOf: (s: string) => string | null): boolean {
  const x = /^ist--sbot-(.+)-approver$/.exec(tmuxSession)?.[1]
  if (!x) return false
  if (x === m) return true
  let owner: string | null = null
  try { owner = managerOf(x) } catch { owner = null }
  return owner ? owner === m : x.startsWith(`${m}-`)
}

/** Live block lines for one daemon (text status). Pure apart from `now`. */
export function formatLiveLines(live: StatusJsonLive | null, kind: string | undefined, now: number): string[] {
  if (kind === 'collector') return []
  if (!live) {
    return ['  Live:     none — no live state file (daemon runs smon-core < 0.4.2, or is just starting); restart it with the current smon for per-session status']
  }
  const age = live.lastUpdated !== null ? ` (updated ${formatDuration(now - live.lastUpdated)} ago)` : ''
  const head = live.fresh
    ? `  Live:     fresh${age}`
    : `  Live:     STALE — ${live.staleReason}${age}; last known values:`
  const extra = live.watchedPerState.length > 0
    ? [`    also watched (daemon state; not in its live file${live.preMerge ? ' — smon-core < 0.4.3 daemon, restart it for per-session status' : ''}): ${live.watchedPerState.join(', ')}`]
    : []
  if (live.sessions.length === 0) return [head, '    (no sessions)', ...extra]
  return [head, ...live.sessions.flatMap((s) => formatLiveSession(s, now)), ...extra]
}

/** Unwatched section + sbot approver lines (text status). Pure apart from `now`. */
export function formatReportFooter(r: StatusJson): string[] {
  const out: string[] = []
  const scope = r.filter.manager ? ` of ${r.filter.manager}` : ''
  out.push(`=== Unwatched sessions${scope} (running; no live smon daemon lists them) ===`)
  if (r.unwatched.length === 0) {
    out.push('  none')
  } else {
    let mgr = ''
    for (const u of r.unwatched) {
      if (u.manager !== mgr) {
        mgr = u.manager
        out.push(`${mgr}:`)
      }
      const via = u.managerSource === 'prefix' ? ' [manager by name prefix]' : ''
      const st = u.waiting === true
        ? '⚠️  WAITING — a prompt is on screen and no smon daemon will answer or report it'
        : u.waiting === false ? 'not waiting' : 'screen not captured'
      out.push(`  ${u.session} — ${st}${via}`)
      if (u.listedByDaemonWithoutLive.length > 0) {
        out.push(`    (listed by PID ${u.listedByDaemonWithoutLive.join(', ')} without a live file — restart that daemon with the current smon)`)
      }
      if (u.waiting === true && u.screen) {
        out.push('    screen:')
        for (const l of u.screen.replace(/\s+$/, '').split('\n')) out.push(`    | ${l}`)
      }
    }
  }
  out.push('')
  const a = r.sbotApprover
  out.push(`sbot approver: ${formatApproverTrust({ trusted: a.trusted, workspace: a.workspace })}`)
  if (a.staleApprovers.length > 0) {
    out.push(`  ${a.staleApprovers.length} approver session(s) run outside the approver folder (started by sbot < 2.6.5) — restart each:`)
    for (const s of a.staleApprovers) out.push(`    ${s.restart}    (cwd ${s.cwd})`)
  }
  return out
}

/**
 * Role lines for a watch daemon. Legacy daemons (no `roles`) print nothing.
 *   Roles:      both [w1, w2] · approve [x]
 *   Self-watch: mgr — active (approve-only, lock held)   | standby (another daemon or retrying)
 */
export function formatRoleLines(inst: Pick<SmonState, 'sessions' | 'roles'>): string[] {
  const r = inst.roles
  if (!r) return []
  const self = r.selfWatch?.status === 'active' ? r.selfWatch.session : undefined
  const approve = new Set(r.approve)
  const primary = inst.sessions.filter((s) => !approve.has(s) && s !== self)
  const parts: string[] = []
  if (r.primary) parts.push(`${r.primary} [${primary.join(', ')}]`)
  if (r.approve.length > 0) parts.push(`approve [${r.approve.join(', ')}]`)
  const lines = [`  Roles:    ${parts.length > 0 ? parts.join(' · ') : '-'}`]
  if (r.selfWatch) {
    lines.push(
      r.selfWatch.status === 'active'
        ? `  Self-watch: ${r.selfWatch.session} — active (approve-only, lock held)`
        : `  Self-watch: ${r.selfWatch.session} — standby (another daemon holds it, or retrying)`,
    )
  } else {
    lines.push('  Self-watch: off')
  }
  return lines
}

/**
 * Register status command
 */
export function registerStatusCommand(program: Command): void {
  program
    .command('status')
    .description('Show running smon instances')
    .option('--json', 'Machine-readable JSON on stdout (includes dead/stale entries as alive:false; read-only)')
    .option('-n, --notify <manager>', 'Only this manager: its daemons (notify target or self-watch) and its unwatched sessions')
    .option('--stuck', "Only dead / blocked waiting sessions: orphaned, undelivered-escalation, stuck-judging (> config judgmentTimeoutMs), abandoned (> config abandonedWaitingMs). With --json: adds a 'stuck' field to the full report")
    .action(async (options: { json?: boolean; notify?: string; stuck?: boolean }) => {
      const manager = options.notify?.trim() || undefined
      if (options.stuck) {
        const now = Date.now()
        const th = resolveStuckThresholds(loadSmonConfig())
        for (const w of th.warnings) console.error(`Warning: ${w}`)
        const report = await buildStatusJson({ now, manager })
        const stuck = classifyStuck(report, now, th)
        if (options.json) {
          process.stdout.write(JSON.stringify({ ...report, stuck }, null, 2) + '\n')
        } else {
          for (const l of formatStuckLines(stuck, report.filter.manager)) console.log(l)
        }
        return
      }
      if (options.json) {
        const report = await buildStatusJson({ manager })
        process.stdout.write(JSON.stringify(report, null, 2) + '\n')
        return
      }

      // Text: cleans up dead entries first (listRunningInstances), then reports.
      const now = Date.now()
      const all = listRunningInstances()
      const report = await buildStatusJson({ now, manager })
      const liveByPid = new Map(report.instances.map((i) => [i.pid, i.live]))
      const instances = manager
        ? all.filter((inst) => instanceForManager({ notify: inst.notifySession || null, selfWatch: inst.roles?.selfWatch ?? null, kind: inst.kind ?? 'watch' }, manager))
        : all

      if (instances.length === 0) {
        console.log(manager ? `No smon instances for manager ${manager}` : 'No smon instances running')
      } else {
        console.log('\n=== Running smon instances ===\n')
      }
      for (const inst of instances) {
        const uptime = Math.floor((Date.now() - inst.startedAt) / 1000)
        const mins = Math.floor(uptime / 60)
        const secs = uptime % 60
        console.log(`PID ${inst.pid}:`)
        if (inst.kind === 'collector') {
          console.log(`  Kind:     prompt collector (read-only; stop: smon stop collector)`)
          console.log(`  Sessions: all ist sessions`)
        } else {
          console.log(`  Sessions: ${inst.sessions.join(', ')}`)
          console.log(`  Notify:   ${inst.notifySession || '(none — role approve)'}`)
          for (const l of formatWatchLines(inst)) console.log(l)
          for (const l of formatRoleLines(inst)) console.log(l)
        }
        console.log(`  Interval: ${inst.interval}ms`)
        console.log(`  Log:      ${inst.logFile ?? '(foreground / legacy daemon — not recorded)'}`)
        // The read-only prompt collector sends no keys and runs no inbox
        // delivery, so the notify-only safety-feature check does not apply.
        if (inst.kind !== 'collector') {
          const missing = SMON_SAFETY_FEATURES.filter((f) => !(inst.features ?? []).includes(f))
          if (missing.length > 0) {
            console.log(`  ⚠️  LEGACY DAEMON (version ${inst.version ?? 'unknown'}): does not enforce ${missing.join(', ')} — it can still type into notify-only sessions or into panes showing a prompt (inbox delivery covers ALL sessions). Restart it with the current smon.`)
          }
          console.log(`  Mode:     ${inst.notifyOnly ? `NOTIFY-ONLY (${inst.notifyOnly}) — no keys sent` : 'normal'}`)
        }
        // Per-session markers apply to every daemon; read live.
        const mk = collectMarkers(inst.sessions)
        const marked = [...mk.marked, ...mk.unreadable.map((u) => `${u.session} (marker unreadable → fail-closed: ${u.error})`)]
        const optedOut = mk.optedOut
        if (marked.length > 0) console.log(`  Notify-only (session marker): ${marked.join(', ')}`)
        if (optedOut.length > 0 && inst.notifyOnly === 'config') console.log(`  Marker opt-out (smon.notifyOnly=false): ${optedOut.join(', ')}`)
        for (const l of formatLiveLines(liveByPid.get(inst.pid) ?? null, inst.kind, now)) console.log(l)
        console.log(`  Uptime:   ${mins}m ${secs}s`)
        console.log('')
      }
      console.log('')
      for (const l of formatReportFooter(report)) console.log(l)
    })
}
