/**
 * Key-confirm guard — F1 stage 1 (T2, 2026-10-31, security).
 *
 * ApprovalHandler decorator placed DIRECTLY over every Approver smon-cli builds
 * (watch.ts: the primary pipeline — worker watch and foreman-style
 * `smon watch <manager> -s gate-then-bot` — and the approve-only / self-watch
 * pipelines, under the manager guard). Whatever the watch mode, a prompt that
 * would CONFIRM another session's dialog —
 *
 *   `imessenger key <S> <keys…>`   (not Escape, not arrows only, not a plain "No")
 *   `imessenger approve <S> [N]` / `approve-key <S> …`
 *
 * — is not auto-approved (rule, built-in messaging pass or bot) when smon has
 * handed S's pending prompt to a human (targetVerdict.ts: live 'escalated', or
 * an unresolved escalate / deny / hold / block in the audit), when that state
 * cannot be read, or when the target cannot be identified. The result is an
 * ESCALATION (severity critical) so the manager / owner hears of it and the
 * prompt stays on screen for the human.
 *
 * Stage 1 is session level: no smon record for S → passes on to the Approver
 * (stage 2 adds the request-identity check and strict fail-closed).
 *
 * Backported to 0.10.6 from main 90410ef. Only difference: `optionLabel` is a
 * local copy (keySelection.ts of 0.10.x does not have it).
 */
import type { ApprovalHandler, ApprovalResult, SessionPermissionState } from '@ist/smon-core'
import { extractPromptRegion, segmentCommand } from '@ist/smon-approval'
import { forwardDescribeTarget } from './describeTarget.js'
import { dialogLines, type KeyCommand } from './keySelection.js'
import { scanKeyCommands, stripWrappers } from './managerGuard.js'
import type { TargetSignal } from './targetVerdict.js'

export const KEY_CONFIRM_GUARD_PREFIX = 'key-confirm-guard'

const TAIL_LINES = 30
const OPT = '(?:-{1,2}\\S+\\s+)*'
/** `imessenger [opts] approve|approve-key` anywhere (pre-check / unsegmentable fallback). */
const APPROVE_RE = new RegExp(`\\bimessenger(?:\\.[cm]?js)?\\s+${OPT}approve(?:-key)?(?![\\w-])`)
const KEY_RE = new RegExp(`\\bimessenger(?:\\.[cm]?js)?\\s+${OPT}key(?![\\w-])`)
const SESSION_RE = /^[\w.@:-]+$/
const ARROWS = new Set(['up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown'])
/** Plain refusals (label as optionLabel() returns it). */
const REJECT_LABEL_RE = /^(?:no|no, and tell [\w-]+ what to do differently|아니오|아니요)$/

const OPTION_NUM_RE = /^\s*(\d+)[.)]\s*/
/** Trailing key hints: "(esc)", "(y)". */
const HINT_RE = /\s*\((?:esc|[a-z])\)\s*$/i

/** Option text → its label: number, key hint and spacing removed, lower-cased (= main keySelection.optionLabel). Pure. */
export function optionLabel(text: string): string {
  return String(text ?? '').replace(/\s+/g, ' ').trim().replace(OPTION_NUM_RE, '').replace(HINT_RE, '').trim().toLowerCase()
}

/**
 * Do these keys CONFIRM something on S's dialog? false only for Escape,
 * navigation without Enter, or a choice whose every candidate is a plain "No".
 * Unknown (no screen, unresolved option) → true (fail-safe). Pure.
 */
export function keyConfirms(cmd: KeyCommand, screen: string | null): boolean {
  const keys = cmd.keys.map((k) => k.toLowerCase())
  if (keys.length === 1 && keys[0] === 'escape') return false
  if (keys.every((k) => ARROWS.has(k))) return false
  if (screen == null) return true
  const lines = dialogLines(screen)
  const expect = cmd.expect?.replace(/\s+/g, ' ').trim().toLowerCase()
  let cands: typeof lines = []
  const last = keys[keys.length - 1]
  if (/^\d+$/.test(keys[0]) && (keys.length === 1 || (keys.length === 2 && keys[1] === 'enter'))) {
    cands = lines.filter((l) => l.num === Number(keys[0]))
  } else if (keys.length === 1 && keys[0] === 'enter') {
    cands = lines.filter((l) => l.focused)
  } else if (keys.length === 1 && /^[a-z]$/.test(keys[0])) {
    cands = lines.filter((l) => l.shortcut === keys[0])
  } else if (keys.length >= 2 && last === 'enter' && keys.slice(0, -1).every((k) => ARROWS.has(k)) && expect) {
    cands = lines.filter((l) => l.text.replace(/\s+/g, ' ').toLowerCase().includes(expect))
  }
  if (cands.length === 0) return true
  return !cands.every((c) => REJECT_LABEL_RE.test(optionLabel(c.text)))
}

export type ConfirmScan = { targets: Array<{ session: string; via: 'key' | 'approve'; cmd?: KeyCommand }>; unknown?: string }

/** `imessenger approve|approve-key <S> …` targets of one segment's words, or null. */
function approveTarget(words: string[]): string | null | undefined {
  const w = stripWrappers(words)
  if (!/^imessenger(\.[cm]?js)?$/.test((w[0] ?? '').split('/').pop() ?? '')) return undefined
  let i = 1
  while (i < w.length && w[i].startsWith('-')) i++
  if (w[i] !== 'approve' && w[i] !== 'approve-key') return undefined
  const rest = w.slice(i + 1).filter((x) => !x.startsWith('-'))
  const s = rest[0]
  if (rest.length === 0 && w.slice(i + 1).some((x) => x === '--help' || x === '-h')) return undefined // usage only
  return s !== undefined && SESSION_RE.test(s) ? s : null
}

/**
 * Sessions whose dialog `text` would confirm. A key/approve command whose
 * target cannot be read (unsegmentable, non-literal) → `unknown`. Pure.
 */
export function scanConfirmTargets(text: string): ConfirmScan {
  const t = String(text ?? '')
  const flat = t.replace(/\s+/g, ' ')
  const out: ConfirmScan = { targets: [] }
  if (KEY_RE.test(flat)) {
    const k = scanKeyCommands(t)
    if (k.undecidable) return { targets: [], unknown: `imessenger key: ${k.undecidable}` }
    for (const c of k.cmds) out.targets.push({ session: c.target, via: 'key', cmd: c })
  }
  if (APPROVE_RE.test(flat)) {
    let seg: ReturnType<typeof segmentCommand>
    try { seg = segmentCommand(t) } catch { return { targets: [], unknown: 'imessenger approve: unsegmentable command' } }
    if (!seg.ok) return { targets: [], unknown: 'imessenger approve: unsegmentable command' }
    for (const s of seg.segments) {
      if (s.kind !== 'command') continue
      const a = approveTarget(s.words)
      if (a === undefined) continue
      if (a === null) return { targets: [], unknown: 'imessenger approve: target not literal' }
      out.targets.push({ session: a, via: 'approve' })
    }
  }
  return out
}

function promptText(screen: string): string {
  try {
    const r = extractPromptRegion(screen)
    if (r.found && r.lines.length > 0) return r.lines.join('\n')
  } catch { /* tail */ }
  return String(screen ?? '').split('\n').slice(-TAIL_LINES).join('\n')
}

export interface KeyConfirmGuardOpts {
  resolveRequest: (screen: string, cliType?: string) => { type: string; target?: string }
  resolveCliType?: (session: string) => string | undefined
  /** Read-only capture of the target (decides "plain No"). Absent / null → treated as confirming. */
  captureTarget?: (session: string) => Promise<string | null> | string | null
  /** targetVerdict.createTargetVerdict(). */
  targetVerdict: (session: string) => TargetSignal
  log?: (msg: string) => void
}

/** Judge one screen → block {reason, detail} or null. Never throws (a throw = block). */
export async function judgeKeyConfirm(screen: string, cliType: string | undefined, o: KeyConfirmGuardOpts): Promise<{ kind: string; detail: string } | null> {
  let target = ''
  try { target = o.resolveRequest(screen, cliType).target ?? '' } catch { /* raw text below */ }
  const truncated = !target || /…/.test(target)
  const texts = truncated ? [target, promptText(screen)] : [target]
  for (const text of texts) {
    if (!text) continue
    const scan = scanConfirmTargets(text)
    if (scan.unknown) return { kind: 'target-unknown', detail: scan.unknown }
    for (const t of scan.targets) {
      if (t.via === 'key' && t.cmd) {
        let s: string | null = null
        try { s = o.captureTarget ? await o.captureTarget(t.session) : null } catch { s = null }
        if (!keyConfirms(t.cmd, s)) continue
      }
      const v = o.targetVerdict(t.session)
      if (v) return { kind: v.kind === 'escalated' ? 'target-escalated' : 'target-unreadable', detail: `${t.session}: ${v.detail}` }
    }
  }
  return null
}

export function createKeyConfirmGuard(inner: ApprovalHandler, o: KeyConfirmGuardOpts): ApprovalHandler {
  const log = o.log ?? (() => {})
  const h: ApprovalHandler = {
    describeTarget: forwardDescribeTarget(inner),
    async handlePermission(sessionName: string, screen: string, state: SessionPermissionState): Promise<ApprovalResult> {
      let b: { kind: string; detail: string } | null
      try {
        b = await judgeKeyConfirm(screen, o.resolveCliType?.(sessionName), o)
      } catch (e) {
        b = { kind: 'target-unreadable', detail: `guard error: ${(e as Error)?.message ?? e}` }
      }
      if (!b) return inner.handlePermission(sessionName, screen, state)
      log(`[WARN] [KEY-CONFIRM-GUARD] ${sessionName}: ${b.kind} (${b.detail}) → BLOCK (never auto-approved), prompt left for the human`)
      return {
        action: 'escalated',
        reason: `${KEY_CONFIRM_GUARD_PREFIX}:block:${b.kind}`,
        consecutiveApproves: 0,
        severity: 'critical',
        notice: {
          message:
            `🚫 ${sessionName} wants to confirm another session's prompt (imessenger key/approve), but ${b.detail}. ` +
            `smon left that prompt for a human — not auto-approved. A human must approve ${sessionName}'s command (or the target prompt) directly.`,
        },
      } as ApprovalResult
    },
  }
  if (typeof inner.resetSession === 'function') h.resetSession = (s: string) => inner.resetSession!(s)
  return h
}
