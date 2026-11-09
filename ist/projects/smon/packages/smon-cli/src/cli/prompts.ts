/**
 * prompts command — inspect captured question screens
 * (~/.ist/smon/prompts/YYYY-MM-DD.jsonl, written by `smon watch`).
 *
 *   smon prompts stats [--since 7d|24h|YYYY-MM-DD] [--cli <type>] [--limit N] [--lines N] [--json]
 *   smon prompts show <signature> [--since …] [--limit N] [--raw] [--json]
 */

import { Command } from 'commander'
// Type-only: runtime access goes through loadPromptCore() (dynamic import) so an
// older @ist/smon-core never breaks CLI startup.
import type { PromptRecord, PromptCaptureRecord, PromptDecisionRecord, PromptStats } from '@ist/smon-core'
import { promptCaptureDirOverride } from './promptCaptureWiring.js'
import { loadPromptCore, type PromptCore } from './promptCore.js'
import { runCollector, spawnCollectorDaemon } from './collect.js'

export interface SinceSpec {
  /** ISO timestamp lower bound (inclusive). */
  sinceTs: string
  /** Day-file lower bound (YYYY-MM-DD). */
  sinceDay: string
}

const pad2 = (n: number) => String(n).padStart(2, '0')
const localDay = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`

/**
 * Parse --since: relative "30m" | "24h" | "7d" | "2w", or an absolute date /
 * ISO timestamp. Returns null for invalid input. Pure (clock injectable).
 */
export function parseSince(input: string | undefined, now: Date = new Date()): SinceSpec | null {
  if (!input) return null
  const rel = /^(\d+)\s*([mhdw])$/i.exec(input.trim())
  let d: Date
  if (rel) {
    const n = parseInt(rel[1], 10)
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[rel[2].toLowerCase() as 'm' | 'h' | 'd' | 'w']
    d = new Date(now.getTime() - n * unit)
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(input.trim())) {
    d = new Date(`${input.trim()}T00:00:00`)
  } else {
    d = new Date(input)
  }
  if (isNaN(d.getTime())) return null
  return { sinceTs: d.toISOString(), sinceDay: localDay(d) }
}

function fmtCounts(m: Record<string, number>): string {
  return Object.entries(m)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, v]) => `${k}:${v}`)
    .join(' ') || '-'
}

function fmtTs(ts: string): string {
  const d = new Date(ts)
  return isNaN(d.getTime()) ? ts : `${localDay(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function indent(text: string, prefix: string, maxLines?: number): string {
  // Previews (maxLines set) skip blank lines so every shown line carries text.
  const lines = text.split('\n').filter((l) => maxLines == null || l.trim())
  const shown = maxLines != null ? lines.slice(0, maxLines) : lines
  const out = shown.map((l) => `${prefix}${l}`)
  if (maxLines != null && lines.length > maxLines) out.push(`${prefix}… (+${lines.length - maxLines} lines)`)
  return out.join('\n')
}

export interface StatsRenderOptions {
  since?: SinceSpec | null
  cli?: string
  limit?: number
  lines?: number
  dir?: string
}

/** Render `prompts stats` text from aggregated stats. Pure. */
export function renderPromptStats(stats: PromptStats, o: StatsRenderOptions = {}): string {
  const out: string[] = []
  const scope = [o.since ? `since ${o.since.sinceDay}` : 'all', o.cli ? `cli=${o.cli}` : null].filter(Boolean).join(', ')
  out.push(`Prompt captures: ${stats.total} (${scope}) — ${stats.signatures.length} signature(s)${o.dir ? ` — ${o.dir}` : ''}`)
  if (stats.total === 0) return out.join('\n')
  out.push(`cliType: ${fmtCounts(stats.cliTypes)}`)
  out.push('')
  const limit = o.limit ?? 20
  for (const s of stats.signatures.slice(0, limit)) {
    out.push(
      `${String(s.count).padStart(5)}  ${s.signature}  cli ${fmtCounts(s.cliTypes)}  class ${fmtCounts(s.screenClasses)}  ` +
        `method ${fmtCounts(s.methods)}  actions ${fmtCounts(s.actions)}  sessions ${s.sessions}  last ${fmtTs(s.lastTs)}`
    )
    out.push(indent(s.lastBlock, '       │ ', o.lines ?? 5))
  }
  if (stats.signatures.length > limit) out.push(`… ${stats.signatures.length - limit} more (use --limit)`)
  return out.join('\n')
}

export interface ShowRenderOptions {
  since?: SinceSpec | null
  limit?: number
  raw?: boolean
}

/** Render `prompts show <signature>` (prefix match). Pure given records. */
export function renderPromptShow(records: PromptRecord[], signature: string, o: ShowRenderOptions = {}): string {
  const caps = records.filter(
    (r): r is PromptCaptureRecord =>
      r.kind === 'capture' && r.signature.startsWith(signature) && (!o.since || r.ts >= o.since.sinceTs)
  )
  if (caps.length === 0) return `No captures for signature "${signature}"`
  const decisions = new Map<string, PromptDecisionRecord[]>()
  for (const r of records) {
    if (r.kind !== 'decision') continue
    const arr = decisions.get(r.captureId) ?? []
    arr.push(r)
    decisions.set(r.captureId, arr)
  }
  const sigs = [...new Set(caps.map((c) => c.signature))]
  const out: string[] = []
  out.push(`Signature ${sigs.join(', ')} — ${caps.length} capture(s)`)
  out.push('Skeleton:')
  out.push(indent(caps[caps.length - 1].skeleton, '  '))
  const limit = o.limit ?? 5
  const shown = caps.slice(-limit).reverse()
  for (const c of shown) {
    out.push('')
    const meta = [
      fmtTs(c.ts),
      `session=${c.session}`,
      c.manager ? `manager=${c.manager}` : null,
      `cli=${c.cliType ?? 'unknown'}`,
      c.profile ? `profile=${c.profile}` : null,
      `class=${c.screenClass}`,
      `method=${c.method}`,
      c.requestType ? `request=${c.requestType}` : null,
      `id=${c.captureId}`,
    ].filter(Boolean).join('  ')
    out.push(`── ${meta}`)
    for (const d of decisions.get(c.captureId) ?? []) {
      out.push(`   → ${d.action}: ${d.reason}${d.severity ? ` [${d.severity}]` : ''}`)
    }
    out.push(indent(c.block, '   │ '))
    if (o.raw) {
      out.push('   raw tail:')
      out.push(c.rawTail ? indent(c.rawTail, '   ┊ ') : '   ┊ (not stored — enable with `smon config set promptCapture.rawTail true`)')
    }
  }
  if (caps.length > limit) out.push(`\n… ${caps.length - limit} older capture(s) (use --limit)`)
  return out.join('\n')
}

function resolveDir(core: PromptCore, opt?: string): string {
  return opt || promptCaptureDirOverride() || core.defaultPromptCaptureDir()
}

export function registerPromptsCommand(program: Command): void {
  const cmd = program
    .command('prompts')
    .description('Inspect captured question screens (~/.ist/smon/prompts, written by smon watch)')

  const requireCore = async (): Promise<PromptCore> => {
    const core = await loadPromptCore()
    if (!core) process.exit(1)
    return core!
  }

  cmd
    .command('stats')
    .description('Count captures per prompt signature (with cliType distribution and latest example)')
    .option('--since <when>', 'Only captures since: 30m | 24h | 7d | 2w | YYYY-MM-DD | ISO timestamp')
    .option('--cli <type>', 'Only this cliType (claude|codex|gemini|agy|copilot|aider|unknown)')
    .option('--limit <n>', 'Max signatures to list', '20')
    .option('--lines <n>', 'Example block lines per signature', '5')
    .option('--dir <path>', 'Capture directory (default: $SMON_PROMPTS_DIR or ~/.ist/smon/prompts)')
    .option('--json', 'Print aggregated stats as JSON', false)
    .action(async (opts) => {
      const since = parseSince(opts.since)
      if (opts.since && !since) {
        console.error(`Error: invalid --since "${opts.since}"`)
        process.exit(1)
      }
      const core = await requireCore()
      const dir = resolveDir(core, opts.dir)
      const records = core.readPromptRecords(dir, since?.sinceDay)
      const stats = core.aggregatePromptStats(records, { cliType: opts.cli, sinceTs: since?.sinceTs })
      if (opts.json) {
        console.log(JSON.stringify(stats, null, 2))
        return
      }
      console.log(
        renderPromptStats(stats, {
          since, cli: opts.cli, dir,
          limit: parseInt(opts.limit, 10) || 20,
          lines: parseInt(opts.lines, 10) || 5,
        })
      )
    })

  cmd
    .command('collect')
    .description('Read-only collector: capture waiting question screens from ALL ist sessions (no approval, no keys, no notifications). Singleton; stop with `smon stop collector`.')
    .option('-d, --daemon', 'Run in background', false)
    .option('-i, --interval <ms>', 'Status processing interval', '1500')
    .option('--fallback-interval <ms>', 'Per-session tmux capture-pane period when no server status', '5000')
    .option('--server <url>', 'Detection-server URL or alias (local, remote). Default: config / connection-config')
    .option('--no-server', 'Do not use the detection-server (tmux capture-pane only; prompt screens only)')
    .option('-v, --verbose', 'Verbose logging', false)
    .action(async (opts) => {
      if (opts.daemon) {
        spawnCollectorDaemon(opts)
        process.exit(0)
      }
      await runCollector(opts)
    })

  cmd
    .command('show')
    .description('Show example blocks for a signature (prefix match)')
    .argument('<signature>', 'Signature (or unique prefix) from `smon prompts stats`')
    .option('--since <when>', 'Only captures since: 30m | 24h | 7d | 2w | YYYY-MM-DD | ISO timestamp')
    .option('--limit <n>', 'Max examples (newest first)', '5')
    .option('--raw', 'Also print the raw screen tail', false)
    .option('--dir <path>', 'Capture directory (default: $SMON_PROMPTS_DIR or ~/.ist/smon/prompts)')
    .option('--json', 'Print matching records as JSON', false)
    .action(async (signature: string, opts) => {
      const since = parseSince(opts.since)
      if (opts.since && !since) {
        console.error(`Error: invalid --since "${opts.since}"`)
        process.exit(1)
      }
      const core = await requireCore()
      const records = core.readPromptRecords(resolveDir(core, opts.dir), since?.sinceDay)
      if (opts.json) {
        const caps = records.filter((r) => r.kind === 'capture' && r.signature.startsWith(signature))
        const ids = new Set(caps.map((c) => c.captureId))
        console.log(JSON.stringify(records.filter((r) => ids.has(r.captureId)), null, 2))
        return
      }
      console.log(renderPromptShow(records, signature, { since, limit: parseInt(opts.limit, 10) || 5, raw: opts.raw }))
    })
}
