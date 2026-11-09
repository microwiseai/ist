/**
 * smon pass report [--since 7d] [--top N] [--json] — read-only ledger summary
 * (passbook design §11.5; first cut). Sections:
 *   1. waiting episodes: count, open, verdict effects, cumulative / median wait,
 *      top commands and sessions by cumulative wait
 *   2. additions to the CLIs' own permission files (`cli-allow-added`, §7), with
 *      the notice result — the owner's "who bypassed smon" view
 * Ledger: ~/.ist/smon/ledger (smon-core LedgerStore, written by the gatekeeper).
 */
import { homedir } from 'os'
import { join } from 'path'
import { Command } from 'commander'
import { foldLedger, readLedgerEvents } from '@ist/smon-core'
import { parseSince } from './prompts.js'

export interface ReportResult { code: number; out: string[]; err: string[] }

type Ev = Record<string, any> & { ev: string; ep: string; ts?: string }

export interface CliAddition {
  ts: string | null
  file: string
  count: number
  added: string[]
  notified: string[]
  notifyFailed: string[]
  /** Later retry results for this addition. */
  retries: Array<{ to: string; ok: boolean; attempts: number }>
}

export interface PassReport {
  since: string | null
  episodes: {
    total: number
    open: number
    effects: Record<string, number>
    totalWaitMs: number
    medianWaitMs: number | null
    topCommands: Array<{ command: string; count: number; waitMs: number }>
    topSessions: Array<{ session: string; count: number; waitMs: number }>
  }
  cliAdditions: CliAddition[]
  brokenLines: number
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2)
}

function top<K extends string>(rows: Map<string, { count: number; waitMs: number }>, key: K, n: number) {
  return [...rows].map(([k, v]) => ({ [key]: k, ...v }) as { count: number; waitMs: number } & Record<K, string>)
    .sort((a, b) => b.waitMs - a.waitMs || b.count - a.count).slice(0, n)
}

/** Pure aggregation over ledger events. */
export function buildPassReport(events: Ev[], o: { sinceTs?: string | null; topN?: number; brokenLines?: number } = {}): PassReport {
  const inRange = (e: Ev) => !o.sinceTs || !e.ts || e.ts >= o.sinceTs
  const cfg = events.filter((e) => e.ev === 'cli-allow-added' || e.ev === 'cli-allow-notify')
  const eps = foldLedger(events.filter((e) => e.ev !== 'cli-allow-added' && e.ev !== 'cli-allow-notify') as any)
    .filter((x) => x.open && (!o.sinceTs || (x.firstTs ?? '') >= o.sinceTs))

  const effects: Record<string, number> = {}
  const waits: number[] = []
  const byCmd = new Map<string, { count: number; waitMs: number }>()
  const bySession = new Map<string, { count: number; waitMs: number }>()
  for (const x of eps) {
    const eff = x.verdicts[0]?.effect ?? 'unjudged'
    effects[eff] = (effects[eff] ?? 0) + 1
    const w = x.close?.waitMs ?? 0
    if (x.close?.waitMs !== undefined) waits.push(x.close.waitMs)
    const cmd = String(x.open?.command ?? `(${x.open?.tool ?? 'unknown'})`).slice(0, 120)
    const c = byCmd.get(cmd) ?? { count: 0, waitMs: 0 }
    byCmd.set(cmd, { count: c.count + 1, waitMs: c.waitMs + w })
    const s = x.session ?? '?'
    const ss = bySession.get(s) ?? { count: 0, waitMs: 0 }
    bySession.set(s, { count: ss.count + 1, waitMs: ss.waitMs + w })
  }

  const additions = new Map<string, CliAddition>()
  for (const e of cfg) {
    if (e.ev === 'cli-allow-added' && inRange(e)) {
      additions.set(e.ep, {
        ts: e.ts ?? null, file: String(e.file ?? '?'), count: Number(e.count ?? (e.added?.length ?? 0)),
        added: Array.isArray(e.added) ? e.added.map(String) : [],
        notified: Array.isArray(e.notified) ? e.notified : [], notifyFailed: Array.isArray(e.notifyFailed) ? e.notifyFailed : [],
        retries: [],
      })
    }
  }
  for (const e of cfg) {
    if (e.ev !== 'cli-allow-notify') continue
    additions.get(e.ep)?.retries.push({ to: String(e.to), ok: e.ok === true, attempts: Number(e.attempts ?? 0) })
  }

  const n = o.topN ?? 10
  return {
    since: o.sinceTs ?? null,
    episodes: {
      total: eps.length,
      open: eps.filter((x) => x.unclosed).length,
      effects,
      totalWaitMs: waits.reduce((a, b) => a + b, 0),
      medianWaitMs: median(waits),
      topCommands: top(byCmd, 'command', n),
      topSessions: top(bySession, 'session', n),
    },
    cliAdditions: [...additions.values()].sort((a, b) => String(a.ts).localeCompare(String(b.ts))),
    brokenLines: o.brokenLines ?? 0,
  }
}

const secs = (ms: number) => `${Math.round(ms / 1000)}s`

export function renderPassReport(r: PassReport): string[] {
  const out: string[] = []
  const e = r.episodes
  out.push(`smon pass report${r.since ? ` (since ${r.since})` : ''}`)
  out.push('')
  out.push(`Waiting episodes: ${e.total} (still open ${e.open}) · total wait ${secs(e.totalWaitMs)} · median ${e.medianWaitMs === null ? '-' : secs(e.medianWaitMs)}`)
  out.push(`  verdicts: ${Object.entries(e.effects).map(([k, v]) => `${k} ${v}`).join(' · ') || '-'}`)
  if (e.topCommands.length) {
    out.push('  top commands by total wait:')
    for (const c of e.topCommands) out.push(`    ${String(c.count).padStart(4)}×  ${secs(c.waitMs).padStart(6)}  ${c.command}`)
  }
  if (e.topSessions.length) {
    out.push('  top sessions by total wait:')
    for (const s of e.topSessions) out.push(`    ${String(s.count).padStart(4)}×  ${secs(s.waitMs).padStart(6)}  ${s.session}`)
  }
  out.push('')
  out.push(`CLI permission-file additions: ${r.cliAdditions.length}`)
  for (const a of r.cliAdditions) {
    const failedForGood = a.retries.filter((x) => !x.ok).map((x) => x.to)
    const lateOk = a.retries.filter((x) => x.ok).map((x) => x.to)
    const notice = [
      a.notified.length ? `noticed ${a.notified.join(', ')}` : '',
      lateOk.length ? `noticed late ${lateOk.join(', ')}` : '',
      failedForGood.length ? `NOT noticed ${failedForGood.join(', ')}` : '',
      a.notifyFailed.length && !a.retries.length ? `pending retry ${a.notifyFailed.join(', ')}` : '',
    ].filter(Boolean).join('; ')
    out.push(`  ${a.ts ?? '?'}  ${a.file}  +${a.count}  [${notice || 'no notice'}]`)
    for (const x of a.added.slice(0, 5)) out.push(`      + ${x}`)
    if (a.added.length > 5) out.push(`      … ${a.added.length - 5} more`)
  }
  if (r.brokenLines) out.push('', `(${r.brokenLines} unreadable ledger line(s) skipped)`)
  return out
}

export async function runPassReport(
  o: { since?: string; top?: string; json?: boolean },
  deps: { ledgerDir?: string; now?: Date } = {},
): Promise<ReportResult> {
  let since = null as ReturnType<typeof parseSince>
  if (o.since) {
    since = parseSince(o.since, deps.now)
    if (!since) return { code: 1, out: [], err: [`Error: --since must be 30m | 24h | 7d | 2w | YYYY-MM-DD | ISO time (got '${o.since}')`] }
  }
  const dir = deps.ledgerDir ?? join(homedir(), '.ist', 'smon', 'ledger')
  const { events, broken } = await readLedgerEvents(dir, since ? { sinceDay: since.sinceDay } : {})
  const r = buildPassReport(events as Ev[], { sinceTs: since?.sinceTs ?? null, topN: Number(o.top ?? 10) || 10, brokenLines: broken })
  return { code: 0, out: o.json ? [JSON.stringify(r, null, 2)] : renderPassReport(r), err: [] }
}

export function registerReportCommand(pass: Command): void {
  pass
    .command('report')
    .description('Read-only ledger summary: waiting episodes and verdicts, and additions to the CLIs’ own permission files')
    .option('--since <when>', '30m | 24h | 7d | 2w | YYYY-MM-DD | ISO time')
    .option('--top <n>', 'Rows in the top lists', '10')
    .option('--json', 'Structured JSON output', false)
    .action(async (o: { since?: string; top?: string; json?: boolean }) => {
      const r = await runPassReport(o)
      for (const l of r.out) console.log(l)
      for (const l of r.err) console.error(l)
      if (r.code !== 0) process.exit(r.code)
    })
}
