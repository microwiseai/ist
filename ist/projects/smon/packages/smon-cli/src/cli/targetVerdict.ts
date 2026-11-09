/**
 * F1 stage 1 (T2, 2026-10-31, security): has smon handed the TARGET session's
 * pending prompt to a human?
 *
 * Incident 10-30 (sub-mgr, 11:47–11:59Z): smon escalated a worker's prod
 * `gcloud run deploy` (and other deny / sensitive-path prompts), then the
 * manager's `imessenger key <worker> 1 --expect "Yes"` was auto-approved — the
 * guard only judged the option, never smon's own verdict on that prompt.
 *
 * Signals (target SESSION level — request identity is stage 2):
 *   (a) live  — a FRESH smon-core live file (~/.ist/smon/live/<pid>.json,
 *       contract v1) lists the target with waitingStatus 'escalated';
 *   (b) audit — in the audit day files of today + yesterday (UTC, as
 *       smon-audit names them) the target's latest human-handed verdict
 *       (escalate, 'Already escalated' skip, deny / hold / block, guard block,
 *       "human only") has no later resolution (approve / reject /
 *       closed-externally, a no-dialog / prompt-closed skip, or a record of a
 *       different request = the prompt moved on).
 * Either → 'escalated'. Reading either source fails (other than "does not
 * exist") → 'unreadable' (fail-closed). No record at all → null (stage 1 lets
 * it through; strict fail-closed waits for the owner's decision).
 *
 * Every daemon appends to the same audit day file, so verdicts of OTHER smon
 * daemons are seen too. Day files are read incrementally (only the appended
 * bytes since the last call) — a 20 MB day file is parsed once.
 *
 * Backported to 0.10.6 from main 90410ef (unchanged).
 */
import { closeSync, fstatSync, openSync, readdirSync, readSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { LIVE_STALE_AFTER_MS, LIVE_STATE_SCHEMA_VERSION } from '@ist/smon-core'

export type TargetSignal = { kind: 'escalated' | 'unreadable'; detail: string } | null

// ─── record classification (pure) ───────────────────────────────────────────

export type RecordClass = 'open' | 'resolve' | 'neutral'

/** Reasons meaning "left for a human". */
const OPEN_REASON_RE = /escalat|(?:^|:)(?:deny|hold|block)(?::|$)|passbook-hold|human only|manager-guard:block/i
/** Skip reasons meaning "no prompt on screen any more". */
const GONE_REASON_RE = /no-dialog|prompt-closed|prompt-text-in-tool-output/i

/** One audit record → its class. Human-handed wins over "gone" (fail-safe). Pure. */
export function classifyRecord(action: unknown, reason: unknown): RecordClass {
  const a = String(action ?? '')
  const r = String(reason ?? '')
  if (a === 'escalate') return 'open'
  if (a === 'approve' || a === 'reject' || a === 'closed-externally') return 'resolve'
  if (OPEN_REASON_RE.test(r)) return 'open'
  if (GONE_REASON_RE.test(r)) return 'resolve'
  return 'neutral'
}

export interface AuditEvent {
  ts: number
  cls: RecordClass
  /** Request signature (type + target, or its redaction hash). */
  key: string
  reason: string
}

/** Request signature of a raw audit record. Pure. */
export function requestKey(req: unknown): string {
  const r = (req && typeof req === 'object' ? req : {}) as { type?: unknown; target?: unknown; targetInfo?: { sha256?: unknown } }
  const t = typeof r.target === 'string' ? r.target : r.targetInfo && typeof r.targetInfo.sha256 === 'string' ? `#${r.targetInfo.sha256}` : ''
  return `${String(r.type ?? '')}\u0000${t}`
}

/**
 * Events of one session (any order) → the unresolved human-handed event, or
 * null. Sorted by ts (append order is not ts order across writers). Pure.
 */
export function unresolvedOpen(events: AuditEvent[]): AuditEvent | null {
  const ev = [...events].sort((x, y) => x.ts - y.ts)
  let open: AuditEvent | null = null
  for (const e of ev) {
    if (e.cls === 'open') { open = e; continue }
    if (!open) continue
    if (e.cls === 'resolve' || e.key !== open.key) open = null
  }
  return open
}

// ─── audit day files (incremental) ──────────────────────────────────────────

export function auditDir(): string {
  return process.env.SMON_AUDIT_DIR || join(homedir(), '.ist', 'smon', 'audit')
}

interface FileCache {
  dev: number
  ino: number
  offset: number
  partial: string
  /** session → events, consecutive duplicates (same cls+key+reason) collapsed to the latest. */
  sessions: Map<string, AuditEvent[]>
}

const isMissing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT'

function addEvent(c: FileCache, line: string): void {
  if (!line.trim()) return
  let d: any
  try { d = JSON.parse(line) } catch { return } // torn / foreign line: skipped like readAudit does
  if (!d || typeof d !== 'object' || typeof d.session !== 'string') return
  const dec = d.decision && typeof d.decision === 'object' ? d.decision : {}
  const ts = Date.parse(String(d.ts ?? ''))
  const reason = typeof dec.reason === 'string' ? dec.reason : ''
  // Redacted reason (SMON_AUDIT_REDACT): a skip cannot be told apart → counted as human-handed (fail-safe).
  const cls = typeof dec.reason !== 'string' && dec.reasonInfo && dec.action === 'skip' ? 'open' : classifyRecord(dec.action, reason)
  const e: AuditEvent = { ts: Number.isNaN(ts) ? 0 : ts, cls, key: requestKey(d.request), reason }
  let list = c.sessions.get(d.session)
  if (!list) { list = []; c.sessions.set(d.session, list) }
  const last = list[list.length - 1]
  if (last && last.cls === e.cls && last.key === e.key && last.reason === e.reason) { if (e.ts > last.ts) last.ts = e.ts; return }
  list.push(e)
}

export interface AuditReader {
  /** Events of `session` in the given day files. Throws on a read failure other than ENOENT. */
  events(session: string, now?: number): AuditEvent[]
}

const CHUNK = 1 << 20

/** Incremental reader over audit-<day>.jsonl (today + yesterday, UTC). */
export function createAuditReader(dir: () => string = auditDir): AuditReader {
  const cache = new Map<string, FileCache>()
  const refresh = (file: string): FileCache | null => {
    let fd: number
    try { fd = openSync(file, 'r') } catch (e) { if (isMissing(e)) { cache.delete(file); return null } throw e }
    try {
      const st = fstatSync(fd)
      let c = cache.get(file)
      if (!c || c.dev !== st.dev || c.ino !== st.ino || st.size < c.offset) {
        c = { dev: st.dev, ino: st.ino, offset: 0, partial: '', sessions: new Map() }
        cache.set(file, c)
      }
      const buf = Buffer.alloc(CHUNK)
      while (c.offset < st.size) {
        const n = readSync(fd, buf, 0, Math.min(CHUNK, st.size - c.offset), c.offset)
        if (n <= 0) break
        c.offset += n
        const text = c.partial + buf.toString('utf8', 0, n)
        const lines = text.split('\n')
        c.partial = lines.pop() ?? ''
        for (const l of lines) addEvent(c, l)
      }
      return c
    } finally {
      closeSync(fd)
    }
  }
  return {
    events(session: string, now: number = Date.now()): AuditEvent[] {
      const d = dir()
      const days = [new Date(now - 86_400_000), new Date(now)].map((x) => x.toISOString().slice(0, 10))
      const files = days.map((day) => join(d, `audit-${day}.jsonl`))
      for (const k of [...cache.keys()]) if (!files.includes(k)) cache.delete(k)
      const out: AuditEvent[] = []
      for (const f of files) {
        const c = refresh(f)
        if (c) out.push(...(c.sessions.get(session) ?? []))
      }
      return out
    },
  }
}

// ─── live files ─────────────────────────────────────────────────────────────

export function liveDir(): string {
  return process.env.SMON_LIVE_DIR || join(homedir(), '.ist', 'smon', 'live')
}

const pidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch (e: any) { return e?.code === 'EPERM' }
}

/**
 * Fresh live files listing `session` as escalated → detail; null when none.
 * A missing dir / a file that vanished = nothing. A file that cannot be read or
 * parsed, or a readdir failure → throws (caller fails closed). Stale files
 * (dead pid, not updated within LIVE_STALE_AFTER_MS, other schema) are ignored.
 */
export function liveEscalation(
  session: string,
  dir: string = liveDir(),
  now: number = Date.now(),
  isAlive: (pid: number) => boolean = pidAlive,
): string | null {
  let names: string[]
  try { names = readdirSync(dir).filter((n) => /^\d+\.json$/.test(n)) } catch (e) { if (isMissing(e)) return null; throw e }
  for (const name of names) {
    let raw: string
    try { raw = readFileSync(join(dir, name), 'utf-8') } catch (e) { if (isMissing(e)) continue; throw e }
    const data = JSON.parse(raw) // atomic tmp+rename writes: a parse error is a real failure
    if (!data || typeof data !== 'object') throw new Error(`${name}: not an object`)
    if (data.schemaVersion !== LIVE_STATE_SCHEMA_VERSION) continue
    const pid = parseInt(name, 10)
    if (typeof data.lastUpdated !== 'number' || now - data.lastUpdated > LIVE_STALE_AFTER_MS || !isAlive(pid)) continue
    for (const s of Array.isArray(data.sessions) ? data.sessions : []) {
      if (s && s.session === session && s.state === 'waiting' && s.waitingStatus === 'escalated') {
        return `live ${name}: waiting escalated${s.escalation?.reason ? ` (${String(s.escalation.reason).split('\n')[0]})` : ''}`
      }
    }
  }
  return null
}

// ─── combined ───────────────────────────────────────────────────────────────

export interface TargetVerdictDeps {
  live?: (session: string) => string | null
  audit?: AuditReader
  now?: () => number
}

/** The target session's smon verdict signal. Never throws. */
export function createTargetVerdict(deps: TargetVerdictDeps = {}): (session: string) => TargetSignal {
  const live = deps.live ?? ((s: string) => liveEscalation(s))
  const audit = deps.audit ?? createAuditReader()
  const now = deps.now ?? Date.now
  return (session: string): TargetSignal => {
    try {
      const l = live(session)
      if (l) return { kind: 'escalated', detail: l }
    } catch (e) {
      return { kind: 'unreadable', detail: `live state unreadable: ${(e as Error)?.message ?? e}` }
    }
    try {
      const o = unresolvedOpen(audit.events(session, now()))
      if (o) return { kind: 'escalated', detail: `audit ${new Date(o.ts).toISOString()}: ${o.reason.split('\n')[0] || '(redacted reason)'}` }
    } catch (e) {
      return { kind: 'unreadable', detail: `audit unreadable: ${(e as Error)?.message ?? e}` }
    }
    return null
  }
}
