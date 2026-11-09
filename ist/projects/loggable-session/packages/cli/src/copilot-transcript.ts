/**
 * GitHub Copilot CLI transcript — read from copilot's own record.
 *
 * Copilot's interactive UI always runs in the alt screen (no scroll mode), so the screen log
 * (`~/.ist/logs/<name>/*.txt`) only keeps the last screen. The full conversation lives in
 * `~/.copilot/session-state/<session-id>/events.jsonl` (win: `%USERPROFILE%\.copilot\...`),
 * where `<session-id>` is the `--session-id` the adapter passed and isesh recorded in
 * `~/.ist/logs/<name>/metadata.json` (`log_files[i].claude_session_id` / top-level, or a
 * CLI-neutral `cli_session_id` / `session_id`).
 *
 * Read only: user / assistant text, tool calls and results, abort, session.error.
 * Never surfaced: system.message (system prompt), transformedContent, encrypted/reasoning blobs,
 * model.* and session.usage_* events.
 */

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

export interface CopilotPathOptions {
  /** loggable logs root (default `~/.ist/logs`) */
  logsDir?: string
  /** copilot home (default `~/.copilot`) */
  copilotHome?: string
}

export type TranscriptEntry =
  | { kind: 'user'; timestamp: string; text: string }
  | { kind: 'assistant'; timestamp: string; text: string }
  | { kind: 'tool_call'; timestamp: string; name: string; args: string }
  | { kind: 'tool_result'; timestamp: string; success: boolean; text: string }
  | { kind: 'abort'; timestamp: string; reason: string }
  | { kind: 'error'; timestamp: string; message: string }

export interface CopilotTurn {
  number: number
  userMessage: string
  assistantMessage: string
  timestamp: string
  isLive: boolean
}

/** Metadata id fields, CLI-neutral names first (claude_session_id is what isesh writes today). */
const ID_FIELDS = ['cli_session_id', 'session_id', 'claude_session_id'] as const
/** Session ids are uuids — anything else must not be joined into a path. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function home(): string {
  return process.env.HOME || process.env.USERPROFILE || os.homedir()
}

export function defaultLogsDir(): string {
  return path.join(home(), '.ist', 'logs')
}

export function defaultCopilotHome(): string {
  return path.join(home(), '.copilot')
}

function bareName(sessionName: string): string {
  return sessionName.startsWith('ist--') ? sessionName.slice('ist--'.length) : sessionName
}

function pickId(obj: unknown): string | undefined {
  if (!obj || typeof obj !== 'object') return undefined
  for (const k of ID_FIELDS) {
    const v = (obj as Record<string, unknown>)[k]
    if (typeof v === 'string' && SAFE_ID.test(v)) return v
  }
  return undefined
}

/**
 * The CLI session id recorded for one run (1 = latest, same ordering as `tail -r`).
 * Run 1 falls back to the top-level id when the run entry has none.
 */
export function resolveRunSessionId(
  sessionName: string,
  run: number,
  opts?: CopilotPathOptions,
): string | undefined {
  const dir = path.join(opts?.logsDir ?? defaultLogsDir(), bareName(sessionName))
  let meta: any
  try {
    meta = JSON.parse(fs.readFileSync(path.join(dir, 'metadata.json'), 'utf-8'))
  } catch {
    return undefined
  }
  let files: string[] = []
  try {
    files = fs.readdirSync(dir).filter(f => f.endsWith('.txt')).sort().reverse()
  } catch {
    // metadata without a readable dir listing — only the top-level id can apply
  }
  const file = files[run - 1]
  if (file !== undefined && Array.isArray(meta?.log_files)) {
    const id = pickId(meta.log_files.find((l: any) => l?.file === file))
    if (id) return id
  }
  return run === 1 ? pickId(meta) : undefined
}

/** `<copilotHome>/session-state/<id>/events.jsonl` if it exists. */
export function copilotEventsPath(id: string, opts?: CopilotPathOptions): string | undefined {
  if (!SAFE_ID.test(id)) return undefined
  const p = path.join(opts?.copilotHome ?? defaultCopilotHome(), 'session-state', id, 'events.jsonl')
  try {
    return fs.statSync(p).isFile() ? p : undefined
  } catch {
    return undefined
  }
}

/** events.jsonl of a session's run — present only for copilot sessions. */
export function findCopilotEvents(
  sessionName: string,
  run = 1,
  opts?: CopilotPathOptions,
): string | undefined {
  const id = resolveRunSessionId(sessionName, run, opts)
  return id ? copilotEventsPath(id, opts) : undefined
}

function str(v: unknown): string {
  if (typeof v === 'string') return v
  if (v === undefined || v === null) return ''
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

/** Parse events.jsonl text into transcript entries, in file order. Bad lines are skipped. */
export function parseCopilotEvents(text: string): TranscriptEntry[] {
  const out: TranscriptEntry[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let ev: any
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }
    if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') continue
    const d = ev.data && typeof ev.data === 'object' ? ev.data : {}
    const timestamp = typeof ev.timestamp === 'string' ? ev.timestamp : ''
    switch (ev.type) {
      case 'user.message':
        if (typeof d.content === 'string') out.push({ kind: 'user', timestamp, text: d.content })
        break
      case 'assistant.message':
        if (typeof d.content === 'string' && d.content.length > 0) {
          out.push({ kind: 'assistant', timestamp, text: d.content })
        }
        if (Array.isArray(d.toolRequests)) {
          for (const r of d.toolRequests) {
            if (!r || typeof r !== 'object') continue
            out.push({ kind: 'tool_call', timestamp, name: str(r.name) || '?', args: str(r.arguments) })
          }
        }
        break
      case 'tool.execution_complete': {
        const result = d.result && typeof d.result === 'object' ? d.result.content : d.result
        out.push({ kind: 'tool_result', timestamp, success: d.success !== false, text: str(result) })
        break
      }
      case 'abort':
        out.push({ kind: 'abort', timestamp, reason: str(d.reason) })
        break
      case 'session.error':
        out.push({ kind: 'error', timestamp, message: str(d.message ?? d.errorType) })
        break
      default:
        // system.message, model.*, session.usage_*, permission.*, turn markers … — not shown
        break
    }
  }
  return out
}

export function readCopilotEvents(file: string): TranscriptEntry[] {
  return parseCopilotEvents(fs.readFileSync(file, 'utf-8'))
}

/** Local HH:MM:SS of an ISO timestamp ('' when absent/invalid). */
function clock(ts: string): string {
  const d = new Date(ts)
  if (!ts || Number.isNaN(d.getTime())) return ''
  return d.toTimeString().slice(0, 8)
}

/** Human-readable transcript, full text (no truncation). */
export function renderTranscript(entries: TranscriptEntry[]): string {
  const blocks: string[] = []
  for (const e of entries) {
    const t = clock(e.timestamp)
    const at = t ? `[${t}] ` : ''
    switch (e.kind) {
      case 'user':
        blocks.push(`${at}USER\n${e.text}`)
        break
      case 'assistant':
        blocks.push(`${at}ASSISTANT\n${e.text}`)
        break
      case 'tool_call':
        blocks.push(`${at}TOOL ${e.name} ${e.args}`)
        break
      case 'tool_result':
        blocks.push(`${at}RESULT ${e.success ? 'ok' : 'failed'}${e.text ? `\n${e.text}` : ''}`)
        break
      case 'abort':
        blocks.push(`${at}ABORT ${e.reason}`)
        break
      case 'error':
        blocks.push(`${at}ERROR ${e.message}`)
        break
    }
  }
  return blocks.join('\n\n')
}

/** Last `lines` lines of the rendered transcript. */
export function tailTranscript(entries: TranscriptEntry[], lines: number): string {
  return renderTranscript(entries).split('\n').slice(-lines).join('\n')
}

/**
 * Group entries into turns: each user message opens a turn; assistant text (and tool calls)
 * until the next user message is its answer. The last turn is live when it has no assistant
 * text yet and was not aborted.
 */
export function copilotTurns(entries: TranscriptEntry[]): CopilotTurn[] {
  const turns: (CopilotTurn & { done: boolean; tools: string[] })[] = []
  for (const e of entries) {
    if (e.kind === 'user') {
      turns.push({
        number: turns.length + 1,
        userMessage: e.text,
        assistantMessage: '',
        timestamp: e.timestamp,
        isLive: false,
        done: false,
        tools: [],
      })
      continue
    }
    const cur = turns[turns.length - 1]
    if (!cur) continue
    if (e.kind === 'assistant') {
      cur.assistantMessage = cur.assistantMessage ? `${cur.assistantMessage}\n\n${e.text}` : e.text
    } else if (e.kind === 'tool_call') {
      cur.tools.push(`[tool ${e.name}] ${e.args}`)
    } else if (e.kind === 'abort' || e.kind === 'error') {
      cur.done = true
      cur.tools.push(e.kind === 'abort' ? `[aborted: ${e.reason}]` : `[error: ${e.message}]`)
    }
  }
  return turns.map((t, i) => {
    const parts = [...t.tools, t.assistantMessage].filter(Boolean)
    const isLive = i === turns.length - 1 && !t.assistantMessage && !t.done
    return {
      number: t.number,
      userMessage: t.userMessage,
      assistantMessage: parts.join('\n'),
      timestamp: t.timestamp,
      isLive,
    }
  })
}

/** Select turns like loggable-turn: `number` (negative = from end), `{last}` or `{from,to}`. */
export function selectTurn(turns: CopilotTurn[], n: number): CopilotTurn | null {
  const idx = n > 0 ? n - 1 : turns.length + n
  return turns[idx] ?? null
}

export function selectTurns(
  turns: CopilotTurn[],
  opts: { last: number } | { from: number; to: number },
): CopilotTurn[] {
  if ('last' in opts) return turns.slice(-opts.last)
  return turns.slice(Math.max(0, opts.from - 1), opts.to)
}
