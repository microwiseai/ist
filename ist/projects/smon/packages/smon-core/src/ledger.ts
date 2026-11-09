/**
 * Prompt ledger (passbook design §11, P3 smon-core): a record of every
 * approval wait across all live ist sessions.
 *
 * Storage (all under `dir`, default ~/.ist/smon/ledger):
 *   - `YYYY-MM-DD.jsonl`              append-only event lines, bucketed by the
 *                                      UTC day the EPISODE OPENED (decoded from
 *                                      the `ep_<ULID>` id; non-ULID ids → today)
 *   - `snap/YYYY-MM-DD/<ep>[.<tag>].txt.gz`  gzipped screen snapshots
 *
 * Readers fold events by `ep` (foldLedger). A crash mid-episode keeps the
 * `open` line → the episode shows up as `unclosed`.
 *
 * v2 schema (§11.2): no option / reason fields parsed from a CLI's prompt
 * format. The prompt window text (§3B) is the source of truth; reports derive
 * anything else from it.
 *
 * Redaction: a line that looks like a secret (smon-core sensitiveLineMask) is
 * replaced with `[redacted:sha256:<8 hex>]` (hash of the original line, so
 * identical secrets stay correlatable); everything else is kept whole — no
 * truncation. Applied to every free-text field and to snapshots.
 *
 * Retention (§11.1): ledger 180 days, snapshots 30 days; per-day caps 50 MB
 * (ledger, further events of that day are dropped) / 200 MB (snapshots, the
 * oldest snapshots of that day are deleted first). Enforced at construction
 * and again on the first write of each new day.
 *
 * Writer contract: async, serialized, never throws / rejects (same pattern as
 * PromptCaptureStore). `flush()` resolves when queued writes settled.
 */
import { createHash, randomBytes } from 'crypto'
import { existsSync, promises as fsp } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { gzip, gunzip } from 'zlib'
import { promisify } from 'util'
import { sensitiveLineMask } from './promptCapture.js'

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

// ────────────────────────────────────────────────────────────────────────────
// Schema (§11.2)
// ────────────────────────────────────────────────────────────────────────────

/** Prompt window (§3B.1) as recorded: verbatim text + how it was cut. */
export interface LedgerWindow {
  text: string
  lines: number
  method: 'diff' | 'tail'
  hash: string
  omittedLines?: number
}

export type LedgerTool = 'bash' | 'edit' | 'write' | 'read' | 'webfetch' | 'other' | `mcp:${string}`
export type LedgerEffect = 'pass' | 'hold' | 'block' | 'none' | 'cannot-judge'

interface Base {
  ep: string
  /** ISO time; filled by the store when absent. */
  ts?: string
  /** Number of `[redacted:…]` lines in this event (set by the store). */
  redacted?: number
}

export interface LedgerOpen extends Base {
  ev: 'open'
  session: string
  profile?: string
  manager?: string
  cli?: string
  tool?: LedgerTool | string
  /** Whole command (wrapping recovered); `truncated` when it could not be. */
  command?: string
  truncated?: boolean
  window: LedgerWindow
  seen?: number
  cwd?: string
  key?: string
  keyVersion?: number
  snap?: string
  /** Shadow-mode gatekeeper (§3.4). */
  shadow?: boolean
  /** PromptCapture cross-reference (§11.7). */
  captureId?: string
}

/** Re-detection merged into the same pending (§3A.3). */
export interface LedgerSeen extends Base { ev: 'seen'; seen: number }

/** Additional snapshot (e.g. before [B] cancel, or before close when the screen changed). */
export interface LedgerSnap extends Base { ev: 'snap'; snap: string; tag?: string }

export interface LedgerSegment { text: string; effect: LedgerEffect | string; entry?: string | null }

export interface LedgerVerdict extends Base {
  ev: 'verdict'
  by: 'gate' | 'bot'
  effect: LedgerEffect
  entry?: string | null
  scope?: string | null
  reason: string
  segments?: LedgerSegment[]
  shadow?: boolean
}

export interface LedgerEscalate extends Base {
  ev: 'escalate'
  /** Manager session name, or 'owner'. */
  to: string
  line: string
}

export interface LedgerReply extends Base {
  ev: 'reply'
  actor: string // 'smon-bot' | 'manager:<M>' | 'owner'
  kind: 'input' | 'cancel'
  text?: string | null
  enter?: boolean
  message?: string | null
  once?: boolean
  via?: 'responder' | 'imessenger' | 'smon pass reply' | string
}

export interface LedgerClose extends Base {
  ev: 'close'
  outcome: 'approved' | 'rejected' | 'cancelled' | 'vanished'
  resolvedBy: string // 'smon-bot' | 'manager:<M>' | 'human' | 'unknown'
  answer?: 'input' | 'cancel' | null
  waitMs?: number
}

export type LedgerEvent = LedgerOpen | LedgerSeen | LedgerSnap | LedgerVerdict | LedgerEscalate | LedgerReply | LedgerClose
export type LedgerEventType = LedgerEvent['ev']

// ────────────────────────────────────────────────────────────────────────────
// Episode ids (ep_<ULID>)
// ────────────────────────────────────────────────────────────────────────────

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** `ep_` + ULID (48-bit ms time + 80 random bits, Crockford base32). */
export function newEpisodeId(nowMs: number = Date.now(), rand: (n: number) => Uint8Array = (n) => randomBytes(n)): string {
  let t = Math.max(0, Math.floor(nowMs))
  let time = ''
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time
    t = Math.floor(t / 32)
  }
  const r = rand(16)
  let random = ''
  for (let i = 0; i < 16; i++) random += CROCKFORD[r[i] % 32]
  return `ep_${time}${random}`
}

/** Open time (ms) encoded in an `ep_<ULID>` id, or null. Pure. */
export function episodeTime(ep: string): number | null {
  const m = /^ep_([0-9A-HJKMNP-TV-Z]{10})[0-9A-HJKMNP-TV-Z]{16}$/.exec(ep ?? '')
  if (!m) return null
  let t = 0
  for (const ch of m[1]) t = t * 32 + CROCKFORD.indexOf(ch)
  return Number.isFinite(t) ? t : null
}

/** UTC `YYYY-MM-DD` of a time. Pure. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

// ────────────────────────────────────────────────────────────────────────────
// Redaction (replace with hash, keep everything else)
// ────────────────────────────────────────────────────────────────────────────

export const REDACTED_PREFIX = '[redacted:sha256:'

export function redactedLine(line: string): string {
  return `${REDACTED_PREFIX}${createHash('sha256').update(line).digest('hex').slice(0, 8)}]`
}

/** Sensitive lines → `[redacted:sha256:<8>]`; nothing truncated. Pure. */
export function redactWithHash(text: string): { text: string; redacted: number } {
  if (!text) return { text: text ?? '', redacted: 0 }
  const lines = text.split('\n')
  const mask = sensitiveLineMask(lines)
  let redacted = 0
  const out = lines.map((l, i) => {
    if (!mask[i]) return l
    redacted++
    return redactedLine(l)
  })
  return { text: out.join('\n'), redacted }
}

/** Copy of an event with every free-text field redacted. Pure. */
export function redactEvent<E extends LedgerEvent>(ev: E): E {
  let n = 0
  const r = (s: unknown): any => {
    if (typeof s !== 'string') return s
    const x = redactWithHash(s)
    n += x.redacted
    return x.text
  }
  const out: any = { ...ev }
  switch (ev.ev) {
    case 'open':
      out.command = r(ev.command)
      if (ev.window) out.window = { ...ev.window, text: r(ev.window.text) }
      break
    case 'verdict':
      out.reason = r(ev.reason)
      if (Array.isArray(ev.segments)) out.segments = ev.segments.map((sg) => ({ ...sg, text: r(sg.text) }))
      break
    case 'escalate':
      out.line = r(ev.line)
      break
    case 'reply':
      out.text = r(ev.text)
      out.message = r(ev.message)
      break
  }
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k]
  if (n > 0) out.redacted = n
  else delete out.redacted
  return out as E
}

// ────────────────────────────────────────────────────────────────────────────
// Store
// ────────────────────────────────────────────────────────────────────────────

export const LEDGER_RETENTION_DAYS = 180
export const SNAP_RETENTION_DAYS = 30
export const LEDGER_MAX_DAY_BYTES = 50 * 1024 * 1024
export const SNAP_MAX_DAY_BYTES = 200 * 1024 * 1024
export const LEDGER_MAX_PENDING = 1000

export function defaultLedgerDir(): string {
  return join(homedir(), '.ist', 'smon', 'ledger')
}

export interface LedgerStoreOptions {
  dir?: string
  now?: () => number
  log?: (msg: string) => void
  ledgerRetentionDays?: number
  snapRetentionDays?: number
  maxLedgerDayBytes?: number
  maxSnapDayBytes?: number
  /** Max queued (unwritten) operations; extra are dropped (counted in `dropped`). */
  maxPending?: number
  /** Run retention on construction (default true). */
  retentionOnStart?: boolean
}

export interface RetentionReport {
  ledgerFiles: number
  snapDirs: number
  snapFiles: number
}

const LEDGER_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/
const DAY_DIR = /^\d{4}-\d{2}-\d{2}$/
const SAFE_EP = /^[A-Za-z0-9_-]{1,80}$/
const SAFE_TAG = /^[A-Za-z0-9_-]{1,32}$/

async function ensurePrivateDir(dir: string): Promise<void> {
  if (existsSync(dir)) return
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
  await fsp.chmod(dir, 0o700).catch(() => {})
}

function dayMinus(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - days)
  return d.toISOString().slice(0, 10)
}

export class LedgerStore {
  readonly dir: string
  private now: () => number
  private log: (msg: string) => void
  private o: Required<Pick<LedgerStoreOptions, 'ledgerRetentionDays' | 'snapRetentionDays' | 'maxLedgerDayBytes' | 'maxSnapDayBytes' | 'maxPending'>>
  private queue: Promise<void> = Promise.resolve()
  private pending = 0
  private lastRetentionDay: string | null = null
  /** Days whose ledger file hit the cap (writes dropped for the rest of the process). */
  private fullDays = new Set<string>()
  private warned = new Set<string>()
  /** Events / snapshots dropped (queue full or day cap). */
  dropped = 0

  constructor(opts: LedgerStoreOptions = {}) {
    this.dir = opts.dir ?? defaultLedgerDir()
    this.now = opts.now ?? Date.now
    this.log = opts.log ?? (() => {})
    this.o = {
      ledgerRetentionDays: opts.ledgerRetentionDays ?? LEDGER_RETENTION_DAYS,
      snapRetentionDays: opts.snapRetentionDays ?? SNAP_RETENTION_DAYS,
      maxLedgerDayBytes: opts.maxLedgerDayBytes ?? LEDGER_MAX_DAY_BYTES,
      maxSnapDayBytes: opts.maxSnapDayBytes ?? SNAP_MAX_DAY_BYTES,
      maxPending: opts.maxPending ?? LEDGER_MAX_PENDING,
    }
    if (opts.retentionOnStart !== false) {
      this.enqueue(async () => {
        if (!existsSync(this.dir)) return
        this.lastRetentionDay = utcDay(this.now())
        await this.retention(this.lastRetentionDay)
      })
    }
  }

  /** Day bucket of an episode: its ULID open time, else today (UTC). */
  dayOf(ep: string): string {
    const t = episodeTime(ep)
    return utcDay(t ?? this.now())
  }

  /** Relative snapshot path for an episode (what `open.snap` / `screen=` reference). */
  snapPath(ep: string, tag?: string): string {
    const safeTag = tag && SAFE_TAG.test(tag) ? `.${tag}` : ''
    return `snap/${this.dayOf(ep)}/${ep}${safeTag}.txt.gz`
  }

  /** Fire-and-forget append of one event. Never throws. */
  append(event: LedgerEvent): void {
    try {
      if (!event || typeof event !== 'object' || typeof (event as any).ev !== 'string' || !SAFE_EP.test(String((event as any).ep ?? ''))) {
        this.warnOnce('bad-event', '[ledger] malformed event ignored')
        return
      }
      const ev = redactEvent({ ...event, ts: event.ts ?? new Date(this.now()).toISOString() } as LedgerEvent)
      const day = this.dayOf(ev.ep)
      this.enqueue(() => this.writeEvent(day, ev))
    } catch (e) {
      this.log(`[ledger] append failed (ignored): ${(e as Error)?.message ?? e}`)
    }
  }

  /**
   * Write a gzipped, redacted snapshot of `screen` for an episode. Returns the
   * relative path synchronously (to put in the open / snap event); the write
   * happens in the queue. Returns null for an unsafe episode id. Never throws.
   */
  snapshot(ep: string, screen: string, tag?: string): string | null {
    try {
      if (!SAFE_EP.test(ep ?? '')) return null
      const rel = this.snapPath(ep, tag)
      const text = redactWithHash(String(screen ?? '')).text
      this.enqueue(() => this.writeSnap(rel, text))
      return rel
    } catch {
      return null
    }
  }

  /** Resolves once queued writes have settled. Never rejects. */
  flush(): Promise<void> {
    return this.queue
  }

  /** Run retention / caps now (also runs at start and once per day). Never rejects. */
  async enforceRetention(): Promise<RetentionReport> {
    let report: RetentionReport = { ledgerFiles: 0, snapDirs: 0, snapFiles: 0 }
    await new Promise<void>((resolve) => {
      this.enqueue(async () => {
        try {
          this.lastRetentionDay = utcDay(this.now())
          report = await this.retention(this.lastRetentionDay)
        } finally {
          resolve()
        }
      }, true)
    })
    return report
  }

  // ── internals ──

  private enqueue(job: () => Promise<void>, force = false): void {
    if (!force && this.pending >= this.o.maxPending) {
      this.dropped++
      this.warnOnce('queue', `[ledger] write queue full (${this.o.maxPending}); dropping`)
      return
    }
    this.pending++
    this.queue = this.queue
      .then(job)
      .catch((e) => { this.log(`[ledger] write failed (ignored): ${(e as Error)?.message ?? e}`) })
      .finally(() => { this.pending-- })
  }

  private warnOnce(key: string, msg: string): void {
    if (this.warned.has(key)) return
    this.warned.add(key)
    this.log(msg)
  }

  private async dailyRetention(): Promise<void> {
    const today = utcDay(this.now())
    if (this.lastRetentionDay === today) return
    this.lastRetentionDay = today
    await this.retention(today)
  }

  private async writeEvent(day: string, ev: LedgerEvent): Promise<void> {
    await ensurePrivateDir(this.dir)
    await this.dailyRetention()
    if (this.fullDays.has(day)) { this.dropped++; return }
    const file = join(this.dir, `${day}.jsonl`)
    const line = JSON.stringify(ev) + '\n'
    let size = 0
    try { size = (await fsp.stat(file)).size } catch { /* new file */ }
    if (size + Buffer.byteLength(line) > this.o.maxLedgerDayBytes) {
      this.fullDays.add(day)
      this.dropped++
      this.log(`[ledger] daily cap ${this.o.maxLedgerDayBytes}B reached for ${day}; further events of that day are dropped`)
      return
    }
    await fsp.appendFile(file, line, { encoding: 'utf-8', mode: 0o600 })
    if (size === 0) await fsp.chmod(file, 0o600).catch(() => {})
  }

  private async writeSnap(rel: string, text: string): Promise<void> {
    await ensurePrivateDir(this.dir)
    await this.dailyRetention()
    const abs = join(this.dir, rel)
    const dayDir = join(abs, '..')
    await ensurePrivateDir(join(this.dir, 'snap'))
    await ensurePrivateDir(dayDir)
    const gz = await gzipAsync(Buffer.from(text, 'utf-8'))
    await fsp.writeFile(abs, gz, { mode: 0o600 })
    // Day cap: oldest snapshots of that day go first (the newest is kept).
    await this.capSnapDir(dayDir, abs)
  }

  private async capSnapDir(dayDir: string, keep?: string): Promise<number> {
    const files: Array<{ p: string; size: number; mtime: number }> = []
    for (const f of await fsp.readdir(dayDir).catch(() => [] as string[])) {
      const p = join(dayDir, f)
      const st = await fsp.stat(p).catch(() => null)
      if (st?.isFile()) files.push({ p, size: st.size, mtime: st.mtimeMs })
    }
    let total = files.reduce((a, f) => a + f.size, 0)
    if (total <= this.o.maxSnapDayBytes) return 0
    files.sort((a, b) => a.mtime - b.mtime || a.p.localeCompare(b.p))
    let removed = 0
    for (const f of files) {
      if (total <= this.o.maxSnapDayBytes) break
      if (f.p === keep) continue
      await fsp.unlink(f.p).catch(() => {})
      total -= f.size
      removed++
    }
    if (removed) this.log(`[ledger] snapshot cap ${this.o.maxSnapDayBytes}B: removed ${removed} oldest snapshot(s) in ${dayDir}`)
    return removed
  }

  private async retention(today: string): Promise<RetentionReport> {
    const report: RetentionReport = { ledgerFiles: 0, snapDirs: 0, snapFiles: 0 }
    try {
      const cut = dayMinus(today, this.o.ledgerRetentionDays)
      for (const f of await fsp.readdir(this.dir).catch(() => [] as string[])) {
        const m = LEDGER_FILE.exec(f)
        if (m && m[1] < cut) {
          await fsp.unlink(join(this.dir, f)).catch(() => {})
          report.ledgerFiles++
        }
      }
    } catch { /* ignore */ }
    try {
      const snapRoot = join(this.dir, 'snap')
      const cut = dayMinus(today, this.o.snapRetentionDays)
      for (const d of await fsp.readdir(snapRoot).catch(() => [] as string[])) {
        if (!DAY_DIR.test(d)) continue
        const p = join(snapRoot, d)
        if (d < cut) {
          await fsp.rm(p, { recursive: true, force: true }).catch(() => {})
          report.snapDirs++
        } else {
          report.snapFiles += await this.capSnapDir(p)
        }
      }
    } catch { /* ignore */ }
    return report
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Reader + fold (pure aggregation lives in smon-cli; this is the shared base)
// ────────────────────────────────────────────────────────────────────────────

export interface ReadLedgerOptions {
  /** Inclusive UTC day lower bound (`YYYY-MM-DD`). */
  sinceDay?: string
  /** Inclusive UTC day upper bound. */
  untilDay?: string
}

/** All events of the ledger files in range, file order. Broken lines are skipped (counted). Never rejects. */
export async function readLedgerEvents(dir: string = defaultLedgerDir(), opts: ReadLedgerOptions = {}): Promise<{ events: LedgerEvent[]; broken: number }> {
  const events: LedgerEvent[] = []
  let broken = 0
  let files: string[] = []
  try { files = (await fsp.readdir(dir)).filter((f) => LEDGER_FILE.test(f)).sort() } catch { return { events, broken } }
  for (const f of files) {
    const day = f.slice(0, 10)
    if (opts.sinceDay && day < opts.sinceDay) continue
    if (opts.untilDay && day > opts.untilDay) continue
    let text = ''
    try { text = await fsp.readFile(join(dir, f), 'utf-8') } catch { continue }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const v = JSON.parse(line)
        if (v && typeof v === 'object' && typeof v.ev === 'string' && typeof v.ep === 'string') events.push(v)
        else broken++
      } catch {
        broken++
      }
    }
  }
  return { events, broken }
}

/** Read a snapshot by its relative path (as stored in events). Null when missing / unsafe. Never rejects. */
export async function readSnapshot(rel: string, dir: string = defaultLedgerDir()): Promise<string | null> {
  if (!/^snap\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9_.-]+\.txt\.gz$/.test(rel ?? '') || rel.includes('..')) return null
  try {
    return (await gunzipAsync(await fsp.readFile(join(dir, rel)))).toString('utf-8')
  } catch {
    return null
  }
}

export interface LedgerEpisode {
  ep: string
  session?: string
  open?: LedgerOpen
  seen: number
  snaps: string[]
  verdicts: LedgerVerdict[]
  escalations: LedgerEscalate[]
  replies: LedgerReply[]
  close?: LedgerClose
  /** No close event (still waiting, or the writer died mid-episode). */
  unclosed: boolean
  /** Events seen for this ep without its open line (open lost / in an unread file). */
  orphan: boolean
  firstTs?: string
  lastTs?: string
}

/** Fold events into episodes (ordered by first event time). Pure. */
export function foldLedger(events: LedgerEvent[]): LedgerEpisode[] {
  const by = new Map<string, LedgerEpisode>()
  for (const e of events) {
    if (!e || typeof e.ep !== 'string') continue
    let x = by.get(e.ep)
    if (!x) {
      x = { ep: e.ep, seen: 0, snaps: [], verdicts: [], escalations: [], replies: [], unclosed: true, orphan: true }
      by.set(e.ep, x)
    }
    if (e.ts) {
      if (!x.firstTs || e.ts < x.firstTs) x.firstTs = e.ts
      if (!x.lastTs || e.ts > x.lastTs) x.lastTs = e.ts
    }
    switch (e.ev) {
      case 'open':
        if (!x.open) {
          x.open = e
          x.session = e.session
          x.orphan = false
          x.seen = Math.max(x.seen, e.seen ?? 1)
          if (e.snap) x.snaps.push(e.snap)
        }
        break
      case 'seen':
        x.seen = Math.max(x.seen, e.seen ?? 0)
        break
      case 'snap':
        if (e.snap) x.snaps.push(e.snap)
        break
      case 'verdict':
        x.verdicts.push(e)
        break
      case 'escalate':
        x.escalations.push(e)
        break
      case 'reply':
        x.replies.push(e)
        break
      case 'close':
        if (!x.close) {
          x.close = e
          x.unclosed = false
        }
        break
    }
  }
  return [...by.values()].sort((a, b) => (a.firstTs ?? '').localeCompare(b.firstTs ?? '') || a.ep.localeCompare(b.ep))
}
