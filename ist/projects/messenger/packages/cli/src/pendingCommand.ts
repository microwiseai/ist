/**
 * imessenger pending [session|pattern ...] [--json] [--full] [--exit-code]
 *
 * Read-only list of the dialogs open in sessions (messenger-status parseDialog: screen only, the
 * detection server is not consulted). No input lock, no event-log line, never presses a key.
 *
 *   no args      every `ist--` session
 *   args         session names (with or without `ist--`); `*` matches any run of characters
 *   --json       one JSON object: {pending: [{session, tmuxSession, dialog}], scanned, unreadable}
 *   --full       the whole command block (default: first 2 lines)
 *   --exit-code  exit 3 when at least one dialog is pending
 *
 * Exit codes (QA M2: "pending" and "error" never share a code):
 *   0  done (nothing pending, or pending without --exit-code)
 *   1  usage error
 *   2  could not tell: every scanned session was unreadable (always), or — with --exit-code —
 *      nothing pending but some sessions unreadable
 *   3  --exit-code and at least one dialog pending (also when other sessions were unreadable)
 *
 * Sessions and captures go through basic / status (terminal-backend: tmux on Linux unchanged,
 * ConPTY on Windows without booting a supervisor — unreachable = no sessions, M10).
 */
import type { DialogInfo } from '@ist/messenger-status'

export const PENDING_USAGE = 'Usage: imessenger pending [session|pattern ...] [--json] [--full] [--exit-code]'
export const PENDING_EXIT = { OK: 0, USAGE: 1, UNREADABLE: 2, PENDING: 3 } as const
const PREFIX = 'ist--'

export interface PendingIo {
  listSessions(): Promise<string[]>
  /** Visible pane text (dim ghost text removed); rejects when it cannot be read */
  capture(tmuxSession: string): Promise<string>
  parseDialog(pane: string): DialogInfo | null
}

export interface PendingArgs { patterns: string[]; json: boolean; full: boolean; exitCode: boolean }

export function parsePendingArgs(args: string[]): PendingArgs | { error: string } {
  const out: PendingArgs = { patterns: [], json: false, full: false, exitCode: false }
  for (const a of args) {
    if (a === '--json') out.json = true
    else if (a === '--full') out.full = true
    else if (a === '--exit-code') out.exitCode = true
    else if (a.startsWith('-')) return { error: `Unknown option: ${a}` }
    else out.patterns.push(a)
  }
  return out
}

const userName = (s: string) => (s.startsWith(PREFIX) ? s.slice(PREFIX.length) : s)

function globRe(p: string): RegExp {
  const body = userName(p).split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')
  return new RegExp(`^${body}$`)
}

export function selectSessions(all: string[], patterns: string[]): string[] {
  if (patterns.length === 0) return all.filter((s) => s.startsWith(PREFIX))
  const res = patterns.map(globRe)
  return all.filter((s) => res.some((re) => re.test(userName(s)) || re.test(s)))
}

export interface PendingResult { code: number; out: string[]; err: string[] }

export async function runPending(args: string[], io: PendingIo): Promise<PendingResult> {
  const parsed = parsePendingArgs(args)
  if ('error' in parsed) return { code: PENDING_EXIT.USAGE, out: [], err: [parsed.error, PENDING_USAGE] }

  const sessions = selectSessions(await io.listSessions(), parsed.patterns)
  const results = await Promise.all(sessions.map(async (s) => {
    try { return { s, dialog: io.parseDialog(await io.capture(s)) } } catch { return { s, dialog: undefined } }
  }))
  const pending = results.filter((r): r is { s: string; dialog: DialogInfo } => !!r.dialog)
  const unreadable = results.filter((r) => r.dialog === undefined).map((r) => userName(r.s))
  const allUnreadable = sessions.length > 0 && unreadable.length === sessions.length
  const code = parsed.exitCode && pending.length > 0 ? PENDING_EXIT.PENDING
    : allUnreadable || (parsed.exitCode && unreadable.length > 0) ? PENDING_EXIT.UNREADABLE
    : PENDING_EXIT.OK
  const err = unreadable.length ? [`Could not read ${unreadable.length} of ${sessions.length} session(s): ${unreadable.join(', ')}`] : []

  if (parsed.json) {
    const obj = {
      pending: pending.map((r) => ({ session: userName(r.s), tmuxSession: r.s, dialog: r.dialog })),
      scanned: sessions.length,
      unreadable,
    }
    return { code, out: [JSON.stringify(obj)], err }
  }

  const out: string[] = []
  for (const { s, dialog: d } of pending) out.push(...formatDialog(userName(s), d, parsed.full))
  out.push(`${pending.length} pending / ${sessions.length} scanned${unreadable.length ? ` (${unreadable.length} unreadable)` : ''}`)
  return { code, out, err }
}

export function formatDialog(name: string, d: DialogInfo, full: boolean): string[] {
  const head = [name, d.kind, d.fingerprint ? `fp=${d.fingerprint}` : d.numbered ? '' : '(unnumbered)']
  if (d.endsSessionOnEnter) head.push('ENTER ENDS THE SESSION')
  const out = [head.filter(Boolean).join('  ')]
  if (d.title) out.push(`  ${d.title}`)
  if (d.command) {
    const lines = d.command.split('\n')
    const shown = full ? lines : lines.slice(0, 2)
    for (const l of shown) out.push(`  │ ${l}`)
    if (shown.length < lines.length) out.push(`  │ … (${lines.length} lines, --full shows all)`)
  }
  if (d.note) out.push(`  ${d.note}`)
  if (d.question) out.push(`  ${d.question}`)
  for (const o of d.options) out.push(`  ${o.focused ? '❯' : ' '} ${o.n !== null ? `${o.n}. ` : ''}${o.text}`)
  return out
}
