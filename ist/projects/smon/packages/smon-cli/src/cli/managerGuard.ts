/**
 * Manager guard — ApprovalHandler decorator for the self-watched manager.
 *
 * Owner decision 2026-10-09 (decision-guard-crew-1009, correction 20:10):
 * every `imessenger …` / `isesh …` command (send, key, cancel, list, start,
 * stop, state …) is judged normally (rules → bot), whatever the relation
 * between caller and target. Only these go to the human (never auto-approved,
 * the prompt stays on screen):
 *
 *   - `imessenger key <S> <key...> [--expect T] [--force]` (messenger-cli ≥ 0.6.0)
 *     when the option those keys choose ON S's CURRENT SCREEN is a persistent
 *     grant ("don't ask again" / always / remember / 기억 …) or ends the session
 *     ("exit" / "No, exit" / 종료 …), when it cannot be resolved (capture failed,
 *     arrows without --expect, multi-key, no dialog …), or with --force.
 *     Option numbers carry no meaning here — the option TEXT decides
 *     (see keySelection.ts).
 *   - deprecated `imessenger approve <S> N` with N ≥ 2 (kept while approve exists)
 *   - `tmux send-keys` / `tmux send` (raw key injection into another pane)
 *
 * Detection is per command segment when the command can be segmented (so a
 * message that merely MENTIONS such a command is data, not a block); when it
 * cannot (loops, `$( )`, `bash -c` …) a regex over the whole text decides, so a
 * blocked command cannot hide inside a construct (an unsegmentable `imessenger
 * key` is undecidable → human). The raw prompt region (or screen tail) is
 * checked the same way.
 */
import type { ApprovalHandler, ApprovalResult, SessionPermissionState } from '@ist/smon-core'
import { extractPromptRegion, segmentCommand } from '@ist/smon-approval'
import { forwardDescribeTarget } from './describeTarget.js'
import { judgeKeySelection, parseKeyArgs, stripRedirections, type KeyCommand, type KeyVerdictKind } from './keySelection.js'

export const MANAGER_GUARD_PREFIX = 'manager-guard'

/** Raw-screen fallback when no prompt region is found. */
const TAIL_LINES = 30

const OPT = '(?:-{1,2}\\S+\\s+)*'
/** `imessenger [opts] approve [opts] <S> [opts] N` with N ≥ 2. */
const APPROVE_N_RE = new RegExp(`\\bimessenger(?:\\.[cm]?js)?\\s+${OPT}approve\\s+${OPT}\\S+\\s+${OPT}0*([2-9]|[1-9]\\d+)(?![\\w.-])`)
/** `tmux [opts] send-keys | send`. */
const SEND_KEYS_RE = /\btmux\b[^;&|\n]*?\s(?:send-keys|send)\b/
/** `imessenger [opts] key` anywhere (pre-check / unsegmentable fallback). */
const KEY_RE = new RegExp(`\\bimessenger(?:\\.[cm]?js)?\\s+${OPT}key(?![\\w-])`)

export type KeyBlock = `imessenger-key-${Exclude<KeyVerdictKind, 'ok'>}` | 'imessenger-key-force'
export type GuardBlock = 'imessenger-approve-option' | 'tmux-send-keys' | KeyBlock

/** Regex view over raw text (unsegmentable commands / screen region). */
export function matchBlockedText(text: string): GuardBlock | null {
  const t = String(text ?? '').replace(/\s+/g, ' ')
  if (SEND_KEYS_RE.test(t)) return 'tmux-send-keys'
  if (APPROVE_N_RE.test(t)) return 'imessenger-approve-option'
  return null
}

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/

/** Strip leading assignments and wrappers that run another command (command, nohup, env, nice, timeout). */
export function stripWrappers(words: string[]): string[] {
  const dropAssign = (w: string[]) => { let i = 0; while (i < w.length && ASSIGN.test(w[i])) i++; return w.slice(i) }
  let w = dropAssign(words)
  for (let n = 0; n < 8 && w.length > 0; n++) {
    const p = w[0]
    if (p === 'command' || p === 'nohup') { w = w.slice(1); continue }
    if (p === 'env') {
      let i = 1
      while (i < w.length && w[i].startsWith('-')) i++
      w = dropAssign(w.slice(i))
      continue
    }
    if (p === 'nice') {
      let i = 1
      if (w[i] === '-n') i += 2
      else if (/^-n?\d+$/.test(w[i] ?? '')) i += 1
      w = w.slice(i)
      continue
    }
    if (p === 'timeout') {
      let i = 1
      while (i < w.length && w[i].startsWith('-')) i += /^-(k|s)$|^--(kill-after|signal)$/.test(w[i]) ? 2 : 1
      w = w.slice(i + 1) // the duration
      continue
    }
    break
  }
  return w
}

/** One segment's words → blocked command, if any. Pure. */
export function blockedSegment(words: string[]): GuardBlock | null {
  const w = stripWrappers(words)
  const prog = (w[0] ?? '').split('/').pop() ?? ''
  if (prog === 'tmux') return w.slice(1).some((x) => x === 'send-keys' || x === 'send') ? 'tmux-send-keys' : null
  if (!/^imessenger(\.[cm]?js)?$/.test(prog)) return null
  let i = 1
  while (i < w.length && w[i].startsWith('-')) i++
  if (w[i] !== 'approve') return null
  const rest = w.slice(i + 1).filter((x) => !x.startsWith('-'))
  const n = rest[1]
  return n !== undefined && /^\d+$/.test(n) && Number(n) >= 2 ? 'imessenger-approve-option' : null
}

/**
 * Blocked command in `command`? Segment-wise when segmentable (quoted message
 * text is data), else the regex over the whole text (fail-safe). Pure.
 */
export function judgeBlocked(command: string): GuardBlock | null {
  const text = String(command ?? '')
  if (!matchBlockedText(text)) return null // cheap pre-check: no candidate anywhere
  let seg: ReturnType<typeof segmentCommand>
  try { seg = segmentCommand(text) } catch { return matchBlockedText(text) }
  if (!seg.ok) return matchBlockedText(text)
  for (const s of seg.segments) {
    if (s.kind !== 'command') continue
    const b = blockedSegment(s.words)
    if (b) return b
  }
  return null
}

/** `imessenger key` commands in `command`. Pure. */
export type KeyScan = { cmds: KeyCommand[]; undecidable?: string }

/** Words of one segment → the `key` arguments, or null when it is not `imessenger key`. */
function keyArgs(words: string[]): string[] | null {
  const w = stripWrappers(words)
  const prog = (w[0] ?? '').split('/').pop() ?? ''
  if (!/^imessenger(\.[cm]?js)?$/.test(prog)) return null
  let i = 1
  while (i < w.length && w[i].startsWith('-')) i++
  return w[i] === 'key' ? w.slice(i + 1) : null
}

/** First word of a wrapped continuation line that belongs to the key command (B4). */
const CONTINUATION_RE = /^(?:-|\d|["'<>&]|(?:enter|escape|esc|up|down|left|right|tab|bspace|space|home|end|pageup|pagedown|ppage|npage|[cm]-\S+)$)/i

/** Is this segment the program `imessenger` alone (its `key …` wrapped to the next line)? */
function bareImessenger(words: string[]): boolean {
  const w = stripWrappers(words)
  return w.length > 0 && /^imessenger(\.[cm]?js)?$/.test((w[0] ?? '').split('/').pop() ?? '') && w.slice(1).every((x) => x.startsWith('-'))
}

/** parseKeyArgs reasons that mean "the command was cut short" (a wrap may hold the rest). */
const INCOMPLETE = /^(target not literal \(missing\)|no keys|--expect without text)$/

/**
 * Every `imessenger key …` in `command`, parsed. An unsegmentable command that
 * mentions one, or a key command whose arguments are not literal, is
 * `undecidable` (fail-safe → human). Pure.
 *
 * B4 (2026-10-24, security): the dialog soft-wraps long commands and the
 * captured target keeps those breaks, which segmentCommand reads as command
 * separators — `… --expect "1. Yes"\n--force` lost its --force (judged as a plain
 * key, auto-approved), `imessenger\nkey S 1` was not seen as a key command at
 * all. A segment following an `imessenger key` segment across a NEWLINE is
 * joined to it when the key command is incomplete (no target / no keys /
 * dangling --expect) or the next line starts like an argument (`-…`, a digit,
 * a quote, a redirection, a tmux key name); `imessenger` alone followed by a
 * `key …` line is joined too. Backstop: a multi-line text whose key commands
 * carry no --force while the text has a `--force` word on a line of its own
 * start is undecidable.
 */
export function scanKeyCommands(command: string): KeyScan {
  const text = String(command ?? '')
  if (!KEY_RE.test(text.replace(/\s+/g, ' '))) return { cmds: [] }
  let seg: ReturnType<typeof segmentCommand>
  try { seg = segmentCommand(text) } catch { return { cmds: [], undecidable: 'unsegmentable command' } }
  if (!seg.ok) return { cmds: [], undecidable: 'unsegmentable command' }
  const cmds: KeyCommand[] = []
  const ss = seg.segments
  for (let i = 0; i < ss.length; i++) {
    const s = ss[i]
    if (s.kind !== 'command') continue
    let words = s.words
    let raw = s.text
    const nextWrapped = () => {
      const n = ss[i + 1]
      return n && n.kind === 'command' && n.op === '\n' ? n : null
    }
    // `imessenger` / `key …` split by a wrap
    let n = nextWrapped()
    if (n && bareImessenger(words) && n.words[0] === 'key') {
      words = [...words, ...n.words]; raw = `${raw} ${n.text}`; i++
    }
    if (!keyArgs(words)) continue
    // pull in wrapped continuation lines
    for (n = nextWrapped(); n; n = nextWrapped()) {
      const cur = parseKeyArgs((() => { const a = stripRedirections(keyArgs(words)!, raw); return Array.isArray(a) ? a : keyArgs(words)! })())
      const incomplete = 'undecidable' in cur && INCOMPLETE.test(cur.undecidable)
      if (!incomplete && !CONTINUATION_RE.test(n.words[0] ?? '')) break
      words = [...words, ...n.words]; raw = `${raw} ${n.text}`; i++
    }
    const rawArgs = keyArgs(words)!
    // B3: `2>&1`, `>/dev/null` … belong to the shell, not to the key list.
    const args = stripRedirections(rawArgs, raw)
    if (!Array.isArray(args)) return { cmds, undecidable: args.undecidable }
    // `imessenger key --help` / `-h` / no arguments prints usage — no key is pressed.
    if (args.length === 0 || (args.length === 1 && (args[0] === '--help' || args[0] === '-h'))) continue
    const k = parseKeyArgs(args)
    if ('undecidable' in k) return { cmds, undecidable: k.undecidable }
    cmds.push(k)
  }
  // B4 backstop: a wrapped --force that could not be attributed to a key command.
  if (cmds.length > 0 && !cmds.some((c) => c.force) && /\n\s*--force(?![\w-])/.test(text)) {
    return { cmds, undecidable: 'wrapped --force not attributable to a key command' }
  }
  return { cmds }
}

/**
 * Judge every key command against its target's current screen. First
 * non-ok → { block, detail }; all ok → null.
 */
export async function judgeKeyCommands(
  scan: KeyScan,
  capture: ((session: string) => Promise<string | null> | string | null) | undefined,
): Promise<{ block: KeyBlock; detail: string } | null> {
  if (scan.undecidable) return { block: 'imessenger-key-undecidable', detail: scan.undecidable }
  for (const c of scan.cmds) {
    if (c.force) return { block: 'imessenger-key-force', detail: `${c.target}: --force` }
    let screen: string | null = null
    try { screen = capture ? await capture(c.target) : null } catch { screen = null }
    const v = judgeKeySelection(c, screen)
    if (v.kind !== 'ok') return { block: `imessenger-key-${v.kind}`, detail: `${c.target}: ${v.detail}` }
  }
  return null
}

function promptText(screen: string): string {
  try {
    const r = extractPromptRegion(screen)
    if (r.found && r.lines.length > 0) return r.lines.join('\n')
  } catch {
    /* fall through to tail */
  }
  return String(screen ?? '').split('\n').slice(-TAIL_LINES).join('\n')
}

export function createManagerGuardHandler(
  inner: ApprovalHandler,
  opts: {
    resolveRequest: (screen: string, cliType?: string) => { type: string; target?: string }
    resolveCliType?: (session: string) => string | undefined
    /** Read-only capture of a key command's TARGET session (smon-core capturePane). Absent/failing → undecidable → human. */
    captureTarget?: (session: string) => Promise<string | null> | string | null
    log?: (msg: string) => void
  },
): ApprovalHandler {
  const log = opts.log ?? (() => {})
  return {
    describeTarget: forwardDescribeTarget(inner),
    async handlePermission(sessionName: string, screen: string, state: SessionPermissionState): Promise<ApprovalResult> {
      let target = ''
      try {
        target = opts.resolveRequest(screen, opts.resolveCliType?.(sessionName)).target ?? ''
      } catch {
        /* best-effort; raw text still checked */
      }
      // The parsed request decides when there is a complete one; without it (or when
      // the screen truncated it) the raw prompt region is checked too.
      const truncated = !target || /…/.test(target)
      const region = truncated ? promptText(screen) : ''
      const hit = (target ? judgeBlocked(target) : null) ?? (truncated ? judgeBlocked(region) : null)
      if (hit) {
        log(`[WARN] [MANAGER-GUARD] ${sessionName}: ${hit} → BLOCK (never auto-approved, rule or bot), prompt left for the human`)
        return { action: 'skipped', reason: `${MANAGER_GUARD_PREFIX}:block:${hit}`, consecutiveApproves: 0 }
      }
      // `imessenger key`: resolve the chosen option on the target's screen.
      for (const text of truncated ? [target, region] : [target]) {
        if (!text) continue
        const k = await judgeKeyCommands(scanKeyCommands(text), opts.captureTarget)
        if (k) {
          log(`[WARN] [MANAGER-GUARD] ${sessionName}: ${k.block} (${k.detail}) → BLOCK (never auto-approved, rule or bot), prompt left for the human`)
          return { action: 'skipped', reason: `${MANAGER_GUARD_PREFIX}:block:${k.block}`, consecutiveApproves: 0 }
        }
      }
      return inner.handlePermission(sessionName, screen, state)
    },
  }
}
