/**
 * @ist/messenger-events - writer (input-injection event log, JSONL)
 *
 * Every automated path that injects text/keys into a session leaves EXACTLY ONE line in
 *   ~/.ist/logs/messenger-events/YYYY-MM-DD.jsonl   (UTC date)
 *
 * - `scope(ctx, fn)` records one line for a whole logical operation (CLI command, BasicSender.send).
 *   Nested scopes are folded into the outermost one; input primitives called inside a scope
 *   only accumulate (keys[], len, sha12) into it.
 * - input primitives (`_primitive`) called OUTSIDE any scope record one line each with via:'lib'.
 *
 * Safety rules:
 * 1. Logging never throws into the caller: every logging error is swallowed.
 * 2. The line is written AFTER the operation finished; no locks, no waits on the input path.
 * 3. Format v:1 is only extended (new fields), never changed.
 * 4. Retention (N days) + daily cap + total cap.
 * 5. No text bodies or screen contents are ever stored: only len / sha12 / tag / session names.
 */

import { AsyncLocalStorage } from 'async_hooks'
import { createHash, Hash } from 'crypto'
import { execFileSync } from 'child_process'
import {
  appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync,
  writeFileSync,
} from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { stripKnownPrefix } from './prefixes.js'
import type { EventCallerSrc, EventFromSrc, EventLogConfig, EventRecord, EventScopeContext } from './types.js'

// ─── Config / env ─────────────────────────────────────────────────────────────

/** Default retention in days (override: IST_MESSENGER_EVENTLOG_RETENTION_DAYS). */
export const RETENTION_DAYS = 120
/** Default daily cap in MB (override: IST_MESSENGER_EVENTLOG_DAILY_MAX_MB). */
export const DAILY_MAX_MB = 64
/** Default total cap in MB (override: IST_MESSENGER_EVENTLOG_TOTAL_MAX_MB). */
export const TOTAL_MAX_MB = 1024

const MB = 1024 * 1024
const DAY_MS = 86400_000
/** How long a cached file size is trusted before re-stat (other processes append too). */
const STAT_TTL_MS = 2000

const RESERVED = new Set([
  'v', 'ts', 'event', 'via', 'caller', 'callerSrc', 'from', 'fromSrc', 'to', 'ok', 'reason', 'durMs',
  'pid', 'ppid', 'parentCmd', 'ver', 'evVer', 'len', 'sha12', 'body', 'keys', 'tag', 'fromTmux',
])
// Note: 'toTmux' is NOT reserved — BasicSender sets it via rec.set() with the resolved tmux name.
// 'body' IS reserved so no caller can smuggle text bodies in through ctx extras or rec.set().

/**
 * Process-wide state shared across duplicate copies of this package (e.g. one nested under
 * basic-messenger and one under messenger-cli), so nested scopes still fold into one line.
 */
interface SharedState {
  als: AsyncLocalStorage<Rec>
  config: EventLogConfig
}
const SHARED_KEY = Symbol.for('@ist/messenger-events.v1')
const shared: SharedState = ((globalThis as Record<symbol, unknown>)[SHARED_KEY] ??= {
  als: new AsyncLocalStorage(),
  config: {},
}) as SharedState

/** Set process-wide defaults for lib callers. Merges with previous configuration. */
export function configure(config: EventLogConfig): void {
  shared.config = { ...shared.config, ...config }
}

function enabled(): boolean {
  return process.env.IST_MESSENGER_EVENTLOG !== '0'
}

function positiveEnv(name: string, def: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return def
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : def
}

/** Effective retention in days (IST_MESSENGER_EVENTLOG_RETENTION_DAYS, default 120). */
export function retentionDays(): number {
  return positiveEnv('IST_MESSENGER_EVENTLOG_RETENTION_DAYS', RETENTION_DAYS)
}

/** Effective daily cap in bytes (IST_MESSENGER_EVENTLOG_DAILY_MAX_MB, default 64). */
export function dailyMaxBytes(): number {
  return Math.floor(positiveEnv('IST_MESSENGER_EVENTLOG_DAILY_MAX_MB', DAILY_MAX_MB) * MB)
}

/** Effective total cap in bytes (IST_MESSENGER_EVENTLOG_TOTAL_MAX_MB, default 1024). */
export function totalMaxBytes(): number {
  return Math.floor(positiveEnv('IST_MESSENGER_EVENTLOG_TOTAL_MAX_MB', TOTAL_MAX_MB) * MB)
}

/** Directory holding the daily JSONL files. */
export function logDir(): string {
  return process.env.IST_MESSENGER_EVENTLOG_DIR || join(homedir(), '.ist', 'logs', 'messenger-events')
}

/** UTC day 'YYYY-MM-DD' of a date. */
export function dayOf(date: Date): string {
  return date.toISOString().slice(0, 10)
}

/** Path of the JSONL file for a given date (UTC; default now). */
export function filePath(date: Date = new Date(), dir: string = logDir()): string {
  return join(dir, `${dayOf(date)}.jsonl`)
}

// ─── Process facts (cached) ───────────────────────────────────────────────────

let _evVer: string | null | undefined
function evVersion(): string | null {
  if (_evVer !== undefined) return _evVer
  try {
    _evVer = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8')).version ?? null
  } catch {
    _evVer = null
  }
  return _evVer ?? null
}

type VersionSource = string | null | (() => string | null)
let _hostVersion: VersionSource = null
let _hostVer: string | null | undefined
/**
 * @internal Register the host lib whose version goes into `ver` (basic-messenger calls this so
 * `ver` keeps meaning "@ist/basic-messenger version"). A function is resolved lazily, once.
 */
export function _registerHostVersion(v: VersionSource): void {
  _hostVersion = v
  _hostVer = undefined
}
function hostVersion(): string | null {
  if (_hostVer !== undefined) return _hostVer
  try {
    _hostVer = typeof _hostVersion === 'function' ? _hostVersion() : _hostVersion
  } catch {
    _hostVer = null
  }
  return _hostVer ?? null
}

const _parentCmd = new Map<number, string | null>()
function parentCmd(ppid: number): string | null {
  if (_parentCmd.has(ppid)) return _parentCmd.get(ppid)!
  let v: string | null = null
  try {
    v = readFileSync(`/proc/${ppid}/comm`, 'utf-8').trim() || null
  } catch {
    v = null
  }
  _parentCmd.set(ppid, v)
  return v
}

let _tmuxSession: string | null | undefined
function tmuxSession(): string | null {
  if (_tmuxSession !== undefined) return _tmuxSession
  _tmuxSession = null
  if (process.env.TMUX) {
    try {
      _tmuxSession =
        execFileSync('tmux', ['display-message', '-p', '#S'], {
          encoding: 'utf-8',
          timeout: 1000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim() || null
    } catch {
      _tmuxSession = null
    }
  }
  return _tmuxSession
}

/** The logging libs themselves are never reported as a caller. */
const SELF_PKGS = new Set(['basic-messenger', 'messenger-events'])
/** Args that belong to a test runner are never matched. */
const TEST_RUNNER_RE = /[\\/]node_modules[\\/](?:\.bin|vitest|jest|jest-cli|mocha|ava|tap|tinypool|@vitest|@jest)[\\/]|[\\/](?:vitest|jest|mocha)(?:\.m?js)?$/

/** '<pkg>@<ver>' for the innermost node_modules/@ist/<pkg>/ in a path (excluding the logging libs). */
function istPkgOf(path: string): string | null {
  if (TEST_RUNNER_RE.test(path)) return null
  const re = /[\\/]node_modules[\\/]@ist[\\/]([^\\/]+)(?=[\\/])/g
  const hits = [...path.matchAll(re)].filter((m) => !SELF_PKGS.has(m[1]))
  const m = hits[hits.length - 1]
  if (!m) return null
  let ver: string | undefined
  try {
    ver = JSON.parse(readFileSync(join(path.slice(0, m.index! + m[0].length), 'package.json'), 'utf-8')).version
  } catch { /* none */ }
  return ver ? `${m[1]}@${ver}` : m[1]
}

/**
 * First arg containing node_modules/@ist/<pkg>/ (as given, or after realpath) → '<pkg>@<version>'
 * ('<pkg>' if the version is unreadable). Skips @ist/basic-messenger, @ist/messenger-events and
 * test-runner args.
 */
export function guessIstCaller(args: string[]): string | null {
  for (const a of args) {
    if (!a) continue
    let hit = istPkgOf(a)
    if (!hit) {
      try { hit = istPkgOf(realpathSync(a)) } catch { hit = null }
    }
    if (hit) return hit
  }
  return null
}

let _selfCaller: string | null | undefined
/** Guess from this process's own argv (argv[1..]). Cached per process. */
function selfCaller(): string | null {
  if (_selfCaller !== undefined) return _selfCaller
  try { _selfCaller = guessIstCaller(process.argv.slice(1)) } catch { _selfCaller = null }
  return _selfCaller
}

const _parentCaller = new Map<number, string | null>()
/** Guess from the parent's /proc/<ppid>/cmdline. Cached per ppid. */
function parentCaller(ppid: number): string | null {
  if (_parentCaller.has(ppid)) return _parentCaller.get(ppid)!
  let v: string | null = null
  try {
    v = guessIstCaller(readFileSync(`/proc/${ppid}/cmdline`, 'utf-8').split('\0'))
  } catch {
    v = null
  }
  _parentCaller.set(ppid, v)
  return v
}

function resolveCaller(ctx: EventScopeContext): { caller: string | null; callerSrc: EventCallerSrc | null } {
  // Explicit callerSrc key (even null): the caller (e.g. CLI --caller → 'flag') decided; use as-is.
  if (Object.prototype.hasOwnProperty.call(ctx, 'callerSrc')) {
    return { caller: ctx.caller ?? null, callerSrc: ctx.callerSrc ?? null }
  }
  if (ctx.caller != null) return { caller: ctx.caller, callerSrc: 'option' }
  if (shared.config.caller != null) return { caller: shared.config.caller, callerSrc: 'config' }
  const env = process.env.IST_MESSENGER_CALLER
  if (env) return { caller: env, callerSrc: 'env' }
  const s = selfCaller()
  if (s) return { caller: s, callerSrc: 'self' }
  const p = parentCaller(process.ppid)
  if (p) return { caller: p, callerSrc: 'parent' }
  return { caller: null, callerSrc: null }
}

/**
 * Auto tag from a leading '[..]' in the injected text:
 *   '[smon] ESCALATE x' → 'smon:escalate', '[IDLE] x' → 'idle', '[from stats-mgr] x' → 'from'.
 * First word inside the brackets, lowercased; if the word right after ']' is ALL CAPS (≥2 chars),
 * append ':' + it lowercased. Only [a-z0-9:-] kept, max 40 chars. null if no leading bracket.
 */
export function extractTag(text: string): string | null {
  try {
    const m = /^\s*\[([^\]\n]*)\]\s*(\S*)/.exec(text)
    if (!m) return null
    const first = (m[1].trim().split(/\s+/)[0] ?? '').toLowerCase()
    const next = m[2].replace(/[:,.;!]+$/, '')
    let tag = first
    if (/^[A-Z][A-Z0-9_]+$/.test(next)) tag += ':' + next.toLowerCase()
    tag = tag.replace(/[^a-z0-9:-]/g, '').slice(0, 40)
    return tag || null
  } catch {
    return null
  }
}

function resolveFrom(ctx: EventScopeContext): { from: string | null; fromSrc: EventFromSrc | null } {
  if (ctx.from != null) return { from: ctx.from, fromSrc: ctx.fromSrc ?? 'option' }
  if (shared.config.from != null) return { from: shared.config.from, fromSrc: 'option' }
  const env = process.env.IST_MESSENGER_FROM
  if (env) return { from: env, fromSrc: 'env' }
  const t = tmuxSession()
  if (t) return { from: t, fromSrc: 'tmux' }
  return { from: null, fromSrc: null }
}

// ─── Scope ────────────────────────────────────────────────────────────────────

class Rec implements EventRecord {
  ok = true
  reason: string | undefined
  extra: Record<string, unknown> = {}
  keys: string[] | undefined
  len: number | undefined
  hash: Hash | undefined
  /** Head of the first injected text — used in-memory for the auto tag only, never written. */
  head: string | undefined

  set(fields: Record<string, unknown>): void {
    try {
      for (const [k, v] of Object.entries(fields)) if (!RESERVED.has(k)) this.extra[k] = v
    } catch { /* ignore */ }
  }
  fail(reason: string): void {
    this.ok = false
    this.reason = String(reason)
  }
  succeed(): void {
    this.ok = true
    this.reason = undefined
  }
  addText(text: string): void {
    try {
      const s = String(text)
      if (this.head === undefined) this.head = s.slice(0, 200)
      this.len = (this.len ?? 0) + s.length
      ;(this.hash ??= createHash('sha256')).update(s, 'utf-8')
    } catch { /* ignore */ }
  }
  addKeys(...keys: string[]): void {
    try {
      ;(this.keys ??= []).push(...keys.map(String))
    } catch { /* ignore */ }
  }
}

/** The active scope's record, if running inside scope(). */
export function current(): EventRecord | undefined {
  return shared.als.getStore()
}

/**
 * Reason from a thrown value: "error:<summary>" where summary = "[<code> ]<first line of message>"
 * (≤200 chars total). Lib-defined reason codes are kebab-case (e.g. 'no-session').
 */
export function reasonOf(err: unknown): string {
  try {
    const e = err as { code?: unknown; message?: unknown }
    const msg = String(e?.message ?? err).split('\n')[0].trim()
    const code = e?.code != null && e.code !== '' ? `${e.code} ` : ''
    return ('error:' + code + msg).slice(0, 200)
  } catch {
    return 'error:unknown'
  }
}

/**
 * Run `fn` and record exactly one line for it (written after `fn` settles).
 * - Nested inside another scope: no line; `fn` receives the OUTER record.
 * - `fn` throws: ok:false, reason=reasonOf(err), then rethrows.
 */
export async function scope<T>(ctx: EventScopeContext, fn: (rec: EventRecord) => T | Promise<T>): Promise<T> {
  const outer = shared.als.getStore()
  if (outer) return await fn(outer)

  const rec = new Rec()
  const start = Date.now()
  try {
    return await shared.als.run(rec, async () => fn(rec))
  } catch (err) {
    try { rec.fail(reasonOf(err)) } catch { /* ignore */ }
    throw err
  } finally {
    write(ctx, rec, start)
  }
}

/**
 * @internal Wrap an input primitive (e.g. a tmux paste/key call). Inside a scope: accumulate only
 * (a thrown error marks the scope failed). Outside: its own via:'lib' line.
 */
export async function _primitive<T>(
  event: string,
  to: string,
  account: (rec: EventRecord) => void,
  fn: () => Promise<T>
): Promise<T> {
  const outer = shared.als.getStore()
  if (outer) {
    try { account(outer) } catch { /* ignore */ }
    try {
      return await fn()
    } catch (err) {
      try { outer.fail(reasonOf(err)) } catch { /* ignore */ }
      throw err
    }
  }
  return scope({ event, via: 'lib', to }, async (rec) => {
    try { account(rec) } catch { /* ignore */ }
    return fn()
  })
}

// ─── Writer ───────────────────────────────────────────────────────────────────

function buildLine(ctx: EventScopeContext, rec: Rec, start: number): Record<string, unknown> {
  const { event, via, caller: _c, from: _f, fromSrc: _fs, to, ...ctxExtra } = ctx
  const { from: fromRaw, fromSrc } = resolveFrom(ctx)
  const who = resolveCaller(ctx)
  // Session names are logged without known tmux prefixes ('ist--msg-mgr' → 'msg-mgr');
  // the original tmux name is kept in fromTmux / toTmux when it differs.
  const from = fromRaw != null ? stripKnownPrefix(fromRaw) : null
  const toRaw = to ?? null
  const toN = toRaw != null ? stripKnownPrefix(toRaw) : null
  const line: Record<string, unknown> = {
    v: 1,
    ts: new Date(start).toISOString(),
    event,
    via: via ?? 'lib',
    caller: who.caller,
    callerSrc: who.callerSrc,
    from,
    fromSrc,
  }
  if (fromRaw != null && from !== fromRaw) line.fromTmux = fromRaw
  line.to = toN
  if (toRaw != null && toN !== toRaw) line.toTmux = toRaw
  line.ok = rec.ok
  if (!rec.ok && rec.reason !== undefined) line.reason = rec.reason
  line.durMs = Date.now() - start
  line.pid = process.pid
  line.ppid = process.ppid
  line.parentCmd = parentCmd(process.ppid)
  line.ver = hostVersion()
  line.evVer = evVersion()
  if (rec.len !== undefined) {
    line.len = rec.len
    line.sha12 = rec.hash ? rec.hash.digest('hex').slice(0, 12) : null
  }
  if (rec.keys !== undefined) line.keys = rec.keys
  for (const [k, v] of Object.entries(ctxExtra)) if (!RESERVED.has(k)) line[k] = v
  for (const [k, v] of Object.entries(rec.extra)) line[k] = v
  // Auto tag only for text injections without an explicit kind.
  if (rec.len !== undefined && line.kind == null) line.tag = rec.head !== undefined ? extractTag(rec.head) : null
  return line
}

function write(ctx: EventScopeContext, rec: Rec, start: number): void {
  try {
    if (!enabled()) return
    const line = buildLine(ctx, rec, start)
    const dir = logDir()
    mkdirSync(dir, { recursive: true })
    const day = dayOf(new Date(start))
    const data = JSON.stringify(line) + '\n'
    try {
      appendCapped(dir, day, data)
    } finally {
      cleanup(dir)
    }
  } catch {
    // never affect the caller
  }
}

// ─── Daily cap ────────────────────────────────────────────────────────────────

interface DayState {
  day: string
  /** Known size of the day file (bytes): last stat + our own appends since. */
  size: number
  statAt: number
  capped: boolean
}
let _dayState: DayState | undefined

function sizeOf(file: string): number {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

/**
 * Append `data` to the day file unless the daily cap is reached. The size check is one statSync at
 * most every STAT_TTL_MS (plus our own byte count), so the append path stays cheap. When the cap is
 * hit, ONE `{event:'capped'}` line is written for that day (exclusive marker file across processes)
 * and every later line of that day is skipped.
 */
function appendCapped(dir: string, day: string, data: string): void {
  const file = join(dir, `${day}.jsonl`)
  const now = Date.now()
  let st = _dayState
  if (!st || st.day !== day) {
    st = _dayState = { day, size: sizeOf(file), statAt: now, capped: false }
  } else if (!st.capped && now - st.statAt > STAT_TTL_MS) {
    st.size = sizeOf(file)
    st.statAt = now
  }
  if (st.capped) return
  const bytes = Buffer.byteLength(data)
  const cap = dailyMaxBytes()
  if (st.size + bytes > cap) {
    st.capped = true
    writeCappedOnce(dir, file, day, st.size, cap)
    return
  }
  appendFileSync(file, data)
  st.size += bytes
}

function cappedMarker(dir: string, day: string): string {
  return join(dir, `.capped-${day}`)
}

function writeCappedOnce(dir: string, file: string, day: string, size: number, cap: number): void {
  try {
    // 'wx' = exclusive create: only the first process to hit the cap that day writes the line.
    closeSync(openSync(cappedMarker(dir, day), 'wx'))
  } catch {
    return
  }
  const line = { v: 1, ts: new Date().toISOString(), event: 'capped', day, capBytes: cap, bytes: size, pid: process.pid, evVer: evVersion() }
  appendFileSync(file, JSON.stringify(line) + '\n')
}

// ─── Cleanup (retention + total cap) ──────────────────────────────────────────

let _lastCleanupDay: string | undefined
const MARKER = '.last-cleanup'
const DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/
const CAPPED_RE = /^\.capped-(\d{4}-\d{2}-\d{2})$/

/**
 * Once per UTC day (marker file + in-process cache):
 * 1. delete YYYY-MM-DD.jsonl older than retentionDays();
 * 2. if all day files together exceed totalMaxBytes(), delete the oldest days first (never today's);
 * 3. delete stale `.capped-<day>` markers.
 */
function cleanup(dir: string): void {
  try {
    const today = dayOf(new Date())
    if (_lastCleanupDay === today) return
    _lastCleanupDay = today
    const marker = join(dir, MARKER)
    try {
      if (readFileSync(marker, 'utf-8').trim() === today) return
    } catch { /* no marker */ }
    writeFileSync(marker, today + '\n')

    const cutoff = dayOf(new Date(Date.now() - retentionDays() * DAY_MS))
    const kept: { name: string; day: string; size: number }[] = []
    for (const name of readdirSync(dir)) {
      const c = CAPPED_RE.exec(name)
      if (c) {
        if (c[1] < today) try { unlinkSync(join(dir, name)) } catch { /* ignore */ }
        continue
      }
      const m = DAY_FILE_RE.exec(name)
      if (!m) continue
      if (m[1] < cutoff) {
        try { unlinkSync(join(dir, name)) } catch { /* ignore */ }
      } else {
        kept.push({ name, day: m[1], size: sizeOf(join(dir, name)) })
      }
    }

    const max = totalMaxBytes()
    let total = kept.reduce((s, f) => s + f.size, 0)
    if (total > max) {
      kept.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
      for (const f of kept) {
        if (total <= max) break
        if (f.day >= today) continue
        try {
          unlinkSync(join(dir, f.name))
          total -= f.size
        } catch { /* ignore */ }
      }
    }
  } catch {
    // ignore
  }
}

/** @internal Reset process caches/config (tests). */
export function _resetForTests(): void {
  shared.config = {}
  _evVer = undefined
  _hostVer = undefined
  _parentCmd.clear()
  _parentCaller.clear()
  _selfCaller = undefined
  _tmuxSession = undefined
  _lastCleanupDay = undefined
  _dayState = undefined
}
