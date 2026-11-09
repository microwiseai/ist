/**
 * pendingMessage — judge (bot) request and escalation message for one pending
 * (passbook design v2 §3B.3-4). Both carry the WHOLE prompt window, the pending
 * id and the remember principle, so the receiver can answer without opening a
 * file (no esc.sh / tail round-trip that itself needs approval).
 *
 * The judge types mirror @ist/sbot judge (cf88460, src/judge/types.ts) by
 * contract — declared here structurally so this package does not need an sbot
 * release to build. Pure.
 */
import { promptCacheSignature, type PromptWindow } from './promptWindow.js'

// ─── judge contract (structural mirror of @ist/sbot judge) ───

export type GateEffect = 'pass' | 'hold' | 'block' | 'none'

export interface JudgeRequestLike {
  pending: string
  session: { name: string; profile?: string; manager?: string; cli?: string }
  window: { text: string; lines?: number; omittedLines?: number; method?: 'diff' | 'tail'; hash?: string; snap?: string }
  gate: {
    effect: GateEffect
    entry: { id: string; match?: string; scope?: string; note?: string } | null
    reason: string
    segments?: Array<{ text: string; effect: GateEffect; entry?: string | null }>
  }
  principles?: string[]
  respond?: Array<'input' | 'cancel-reply' | 'escalate'>
}

/** sbot JudgeOutput. */
export type JudgeOutputLike =
  | { mode: 'input'; text: string; enter: boolean }
  | { mode: 'cancel-reply'; reply: string; once?: boolean }
  | { mode: 'escalate'; why: string }

/** The fixed principle given to every judge (bot, manager, owner). */
export const REMEMBER_PRINCIPLE =
  "Never choose an option that makes the CLI remember the answer (don't ask again / always allow / remember)."

export interface PendingInfo {
  pending: string
  session: string
  profile?: string
  manager?: string
  cli?: string
  /** e.g. `bash` (request type; display only). */
  kind?: string
  window: PromptWindow
  /** Ledger snapshot path of the full window (reference). */
  snap?: string
  gate: JudgeRequestLike['gate']
  /** The waiting command (request target) — masked out of the cache signature. */
  command?: string
}

/**
 * Build the judge request (§3B.3). Principles beyond sbot's defaults are not added here.
 *
 * `window.hash` is what the judge's answer cache is keyed on (sbot Judge
 * signatureOf). Owner v3: the cache serves ONLY gate-pass requests, keyed on
 * the whole window with just the command masked (promptCacheSignature); every
 * other request gets a per-pending key that can never hit.
 */
export function buildJudgeRequest(p: PendingInfo): JudgeRequestLike {
  const hash = p.gate.effect === 'pass' && p.command
    ? promptCacheSignature(p.window.full ?? p.window.text, p.command)
    : `nocache:${p.pending}`
  return {
    pending: p.pending,
    session: { name: p.session, profile: p.profile, manager: p.manager, cli: p.cli },
    window: {
      text: p.window.text,
      lines: p.window.lines,
      omittedLines: p.window.omittedLines,
      method: p.window.method,
      hash,
      ...(p.snap ? { snap: p.snap } : {}),
    },
    gate: p.gate,
  }
}

/**
 * Escalation message (§3B.4). The first line keeps the one-line `[smon]`
 * shape (prefix PENDING); the body is the verbatim window and how to answer.
 */
export function formatPendingEscalation(p: PendingInfo): string {
  const who = [p.profile, p.manager ? `crew ${p.manager}` : null].filter(Boolean).join(', ')
  const head = `[smon] PENDING ${p.pending} ${p.session}${who ? ` (${who})` : ''} ${p.kind ?? 'prompt'} — gate=${p.gate.effect}${p.gate.entry ? ` entry=${p.gate.entry.id}` : ''} reason="${p.gate.reason}"`
  const w = p.window
  return [
    head,
    `──── prompt window (${w.lines} lines, ${w.omittedLines} omitted, ${w.method}) ────`,
    w.text,
    '──── reply ────',
    `number/text: smon pass reply ${p.pending} "<answer>"   (= imessenger send ${p.session} "<answer>")`,
    `complex: smon pass reply ${p.pending} --cancel "<natural-language reply>" [--once]   (= imessenger cancel ${p.session}, then send)`,
    `principle: ${REMEMBER_PRINCIPLE}`,
    ...(p.snap ? [`screen=${p.snap}`] : []),
  ].join('\n')
}
