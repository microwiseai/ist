/**
 * Self-watch escalation (B2, 2026-10-24).
 *
 * The self-watched manager runs an approve-only pipeline (monitor + notifier in
 * dry-run). Before this, a guard BLOCK / undecidable or an approver escalation
 * there was swallowed: nobody was notified, the prompt stayed on screen and the
 * manager stopped for minutes. Now each such prompt is escalated ONCE:
 *
 *   recipient = config `selfWatchEscalateTo` when set (no built-in default — generic),
 *               else the manager itself (its dialog is open, so imessenger holds the
 *               message until it closes; it is still queued and on record)
 *   sender    = smon:<manager> (the self-watch sender), via its own deliverer
 *   dedup     = one notice per prompt identity (hash of the prompt region); the
 *               approver is re-called on the same prompt every ~6 s → not re-sent
 *
 * Auto-approval of safe prompts is unchanged (approved results never reach here).
 */
import { createHash } from 'crypto'
import type { ApprovalResult } from '@ist/smon-core'
import { extractPromptRegion } from '@ist/smon-approval'
import { MANAGER_GUARD_PREFIX } from './managerGuard.js'

/** Same literal-session check as `imessenger key` targets. */
const SESSION_RE = /^[\w.@:-]+$/

export function isValidEscalateTo(v: unknown): v is string {
  return typeof v === 'string' && SESSION_RE.test(v)
}

/** Does this (non-approved) result leave the manager's prompt for a human? Pure. */
export function needsSelfWatchEscalation(r: Pick<ApprovalResult, 'action' | 'reason'>): boolean {
  if (r.action === 'approved') return false
  if (r.action === 'escalated') return true
  return String(r.reason ?? '').startsWith(`${MANAGER_GUARD_PREFIX}:block:`)
}

/** Identity of the prompt on screen: hash of the prompt region (whitespace-normalized), else of the tail. Pure. */
export function promptIdentity(screen: string): string {
  let text = ''
  try {
    const r = extractPromptRegion(screen)
    text = r.found ? r.lines.join('\n') : ''
  } catch { text = '' }
  if (!text) text = String(screen ?? '').split('\n').slice(-30).join('\n')
  return createHash('sha1').update(text.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16)
}

export interface SelfWatchEscalatorDeps {
  /** Config `selfWatchEscalateTo` (already validated) or null. */
  escalateTo: string | null
  /** Send one line to `target` (deliverer with the smon:<manager> sender). */
  send: (target: string, line: string, key: string) => Promise<{ status: string; reason?: string; error?: string }>
  /** Build the manager line (+ detail file) for `session`'s message. */
  formatLine: (session: string, message: string) => { line: string; key: string }
  log: (msg: string) => void
}

export interface SelfWatchEscalator {
  /** Called with every non-approved result of the self-watch pipeline. */
  onResult(session: string, screen: string, r: Pick<ApprovalResult, 'action' | 'reason'>, target?: string): void
  /** Episode end for `session` (prompt gone): the next prompt is new. */
  reset(session: string): void
}

export function createSelfWatchEscalator(deps: SelfWatchEscalatorDeps): SelfWatchEscalator {
  const sent = new Map<string, string>() // session → prompt identity already escalated
  return {
    onResult(session, screen, r, target) {
      if (!needsSelfWatchEscalation(r)) return
      const id = promptIdentity(screen)
      if (sent.get(session) === id) return
      sent.set(session, id)
      const recipient = deps.escalateTo ?? session
      const what = target ? `\ntarget: ${target}` : ''
      const message = `[SELF-WATCH] ${session}: prompt left for a human — ${r.action} (${r.reason})${what}`
      let line: string
      let key: string
      try {
        ({ line, key } = deps.formatLine(session, `${message}\n${screen}`))
      } catch (e) {
        line = message.replace(/\n/g, ' ')
        key = line
        deps.log(`[SELF-WATCH] ${session}: formatting the escalation failed (${(e as Error)?.message ?? e}) — sending the plain line`)
      }
      deps.log(`[WARN] [SELF-WATCH] ${session}: ${r.action} (${r.reason}) → escalating to ${recipient}${recipient === session ? ' (the manager itself — held until its dialog closes; set config selfWatchEscalateTo to reach someone else)' : ''}`)
      deps.send(recipient, line, key).then(
        (o) => deps.log(`[SELF-WATCH] ${session}: escalation to ${recipient}: ${o.status}${o.reason ? ` (${o.reason})` : ''}${o.error ? ` (${o.error})` : ''}`),
        (e) => deps.log(`[SELF-WATCH] ${session}: escalation to ${recipient} failed: ${(e as Error)?.message ?? e}`),
      )
    },
    reset(session) {
      sent.delete(session)
    },
  }
}
