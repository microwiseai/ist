/**
 * Input-box observer: decides from a pane capture whether a pasted message is still sitting in
 * the target CLI's input box, has been submitted (now in the transcript), or vanished.
 *
 * Ported from experiments/multiline-enter/run.mjs (classify/inputBox), generalised from a unique
 * per-trial tag to "probes" derived from the real message text. All matching is done on
 * whitespace-stripped text, so the TUI's line wrapping and continuation indent don't matter.
 */

export type TargetCli = 'claude' | 'codex' | 'other'

/** Per-poll state of our message. */
export type BoxState =
  /** message (probe or paste fold) is visible in the input box */
  | 'IN_BOX'
  /** gone from the box and present in the transcript above it */
  | 'SUBMITTED'
  /** box present, message neither in box nor (newly) in transcript */
  | 'EMPTY'
  /** gone from the box and shown as a QUEUED message (target busy; will run after the turn) */
  | 'QUEUED'
  /** no input box could be parsed (unknown CLI, dialog, boot screen) */
  | 'NOBOX'

export interface Probes {
  /** first N non-whitespace chars of the message (or caller tag) */
  head: string
  /** last N non-whitespace chars of the message (or caller tag) */
  tail: string
}

export interface Box {
  /** text inside the input box */
  text: string
  /** everything above the input box (transcript) */
  above: string
}

const RULE = /^─{20,}/
/** Windows claude's prompt: `>` (+ space/NBSP) on the first non-blank line of the box text */
const BOX_PROMPT_GT = /^\s*>(?:[\s\u00a0]|$)/
/** Claude folds pastes > 800 chars into "[Pasted text #N +k lines]"; codex into "[Pasted Content ...]" */
const FOLD = /\[Pasted (text|Content)/i

export const PROBE_LEN = 24
/** Non-blank lines allowed below Claude's box bottom rule (footer/status/hints) */
export const BOX_MAX_FOOTER_LINES = 8

/**
 * Turn a `capture-pane -e` capture into plain text, DROPPING dim (SGR 2) text.
 * Claude Code draws prompt suggestions dim inside the empty input box; without this a
 * suggestion that resembles our message would read as "still in the box".
 */
export function stripStyled(raw: string): string {
  let out = ''
  let dim = false
  let i = 0
  while (i < raw.length) {
    const ch = raw[i]
    if (ch === '\x1b') {
      const csi = /^\x1b\[([0-9;:?]*)([A-Za-z@`~])/.exec(raw.slice(i, i + 64))
      if (csi) {
        if (csi[2] === 'm') {
          const ps = csi[1] === '' ? ['0'] : csi[1].split(';')
          for (let k = 0; k < ps.length; k++) {
            const p = ps[k]
            if (p === '38' || p === '48' || p === '58') {
              // extended colour: 38;5;n or 38;2;r;g;b — skip its arguments
              k += ps[k + 1] === '5' ? 2 : ps[k + 1] === '2' ? 4 : 0
            } else if (p === '0' || p === '' || p === '22') dim = false
            else if (p === '2') dim = true
          }
        }
        i += csi[0].length
        continue
      }
      const osc = /^\x1b\][^\x07\x1b]*(\x07|\x1b\\)/.exec(raw.slice(i, i + 512))
      if (osc) { i += osc[0].length; continue }
      i++
      continue
    }
    if (ch === '\n' || !dim) out += ch
    i++
  }
  return out
}

export function stripWs(s: string): string {
  return s.replace(/\s+/g, '')
}

export function makeProbes(text: string, tag?: string): Probes {
  const src = stripWs(tag ?? text)
  return { head: src.slice(0, PROBE_LEN), tail: src.slice(-PROBE_LEN) }
}

/** Claude Code input box: text between the last two `────` rules. */
export function claudeBox(pane: string): Box | null {
  const ls = pane.split('\n')
  const idx: number[] = []
  ls.forEach((l, i) => { if (RULE.test(l)) idx.push(i) })
  if (idx.length < 2) return null
  const a = idx[idx.length - 2]
  const b = idx[idx.length - 1]
  // The live box sits at the bottom (only a short footer below it). A box with lots drawn below
  // is stale — scrollback of an earlier frame, or a dialog/menu now occupies the bottom.
  if (ls.slice(b + 1).filter(l => l.trim() !== '').length > BOX_MAX_FOOTER_LINES) return null
  return { text: ls.slice(a + 1, b).join('\n'), above: ls.slice(0, a).join('\n') }
}

/** Codex composer: from the last line starting with `›` to the end. */
export function codexBox(pane: string): Box | null {
  const ls = pane.split('\n')
  let pi = -1
  ls.forEach((l, i) => { if (/^›/.test(l)) pi = i })
  if (pi < 0) return null
  // Selection menus also use "› 1. ..." — that is a dialog, not the composer.
  if (/^›\s*\d+\.\s/.test(ls[pi])) return null
  return { text: ls.slice(pi).join('\n'), above: ls.slice(0, pi).join('\n') }
}

export function inputBox(cli: TargetCli, pane: string): Box | null {
  if (cli === 'claude') return claudeBox(pane)
  if (cli === 'codex') return codexBox(pane)
  return null
}

const DIALOG = [
  /Do you want to proceed/i,
  /Esc to cancel/i,
]
/**
 * Selection list: the focus pointer in front of a numbered option — "❯ 1. Yes", "› 2. No",
 * Windows claude "> 3. No" (M6: claude on Windows draws `>` instead of `❯`, often followed by a
 * NBSP — `\s` covers U+00A0). Any option number, not just 1 (the pointer moves).
 */
export const OPTION_POINTER = /^\s*[❯›>]\s*\d+[.)]\s/
/** Only the bottom of the screen counts — the transcript may quote these phrases. */
const DIALOG_TAIL_LINES = 20

/**
 * Whether a confirmation/selection dialog is showing at the bottom of the pane (permission
 * prompt, trust dialog, menu). Keystrokes sent now would answer the dialog, not reach the box.
 * `promptLine`: the first non-blank line is an input-box prompt line (`❯ …` / `> …`), so the
 * option rule skips it — a message "1. fix it" typed into the box is not a menu.
 */
export function detectDialog(pane: string, promptLine = false): boolean {
  const tail = pane.replace(/\s+$/, '').split('\n').slice(-DIALOG_TAIL_LINES)
  if (DIALOG.some(re => re.test(tail.join('\n')))) return true
  const first = promptLine ? tail.findIndex(l => l.trim() !== '') : -1
  return tail.some((l, i) => i !== first && OPTION_POINTER.test(l))
}

/**
 * Detect the CLI running in the pane. `paneCommand` is tmux `#{pane_current_command}` (may be
 * missing). Falls back to screen heuristics.
 */
export function detectCli(pane: string, paneCommand?: string | null): TargetCli {
  const cmd = (paneCommand ?? '').toLowerCase()
  if (cmd.includes('claude')) return 'claude'
  if (cmd.includes('codex')) return 'codex'
  if (/Claude Code v\d/.test(pane)) return 'claude'
  if (/OpenAI Codex/.test(pane)) return 'codex'
  const box = claudeBox(pane)
  // `❯` anywhere in the box (≤0.5.0 rule), or Windows claude's `>` on the box's first line — the
  // line right under the `─` rule (M6). A bare `^>` elsewhere would match transcript user lines.
  if (box && (/^❯/m.test(box.text) || BOX_PROMPT_GT.test(box.text))) return 'claude'
  return 'other'
}

function count(hay: string, needle: string): number {
  if (!needle) return 0
  return hay.split(needle).length - 1
}

/** Whether our message is visible in the given box text. */
export function boxHasMessage(boxText: string, p: Probes): boolean {
  const t = stripWs(boxText)
  return t.includes(p.head) || t.includes(p.tail) || FOLD.test(boxText)
}

/**
 * Echo check against what the box held BEFORE the paste (0.5.2: a box with other text is pasted
 * onto, not refused). Our message counts as echoed only if the box changed AND it now shows more
 * of our probes (head/tail occurrences) or more paste folds than before — so a human draft that
 * already contains a `[Pasted text` fold or our own words can't pass the check on its own.
 * With an empty `beforeBoxText` this is exactly boxHasMessage().
 */
export function boxEchoed(beforeBoxText: string, boxText: string, p: Probes): boolean {
  const t0 = stripWs(beforeBoxText)
  const t = stripWs(boxText)
  if (t === t0) return false
  const probeCount = (s: string) => p.head === p.tail ? count(s, p.head) : count(s, p.head) + count(s, p.tail)
  const folds = (s: string) => (s.match(/\[Pasted (text|Content)/gi) ?? []).length
  return probeCount(t) > probeCount(t0) || folds(boxText) > folds(beforeBoxText)
}

/** What the input box holds relative to OUR message (exact match, for submitIfBox). */
export type BoxMatch =
  /** exactly our message (or exactly one paste placeholder that fits it) */
  | 'ours'
  /** nothing (dim placeholders/suggestions are not content) */
  | 'empty'
  /** something unrelated */
  | 'other'
  /** our message plus something else (e.g. a human typed more) */
  | 'extra'

const FOLD_ONLY = /^\[Pasted(text|Content)[^\]]*\]$/i

/**
 * The input box's own content: prompt glyph removed; for codex, cut at the first blank line
 * (the composer region otherwise runs into the status/footer lines). A codex message that itself
 * contains blank lines therefore reads as shorter → never 'ours' (the safe direction).
 */
export function boxContent(cli: TargetCli, boxText: string): string {
  // prompt glyph on the box's first non-blank line: `❯` / codex `›` / Windows claude `>` (M6;
  // `\s` also eats the NBSP Windows claude draws after it). Only that one glyph.
  let t = boxText.replace(cli === 'codex' ? /^\s*[❯›]\s?/ : /^\s*[❯›>]\s?/, '')
  if (cli === 'codex') {
    const ls = t.split('\n')
    const cut = ls.findIndex((l, i) => i > 0 && l.trim() === '')
    if (cut > 0) t = ls.slice(0, cut).join('\n')
  }
  return t
}

/**
 * Compare the box with our message after whitespace normalisation (wrapping / continuation
 * indent don't matter). A length tolerance of max(2, 1%) absorbs rendering artefacts; the head
 * and tail probes must still sit at the very start and end.
 * A lone paste placeholder counts as ours only if its line/char count fits the message.
 */
export function matchBox(cli: TargetCli, boxText: string, text: string): BoxMatch {
  const nb = stripWs(boxContent(cli, boxText))
  const nm = stripWs(text)
  if (nb === '') return 'empty'
  if (nm === '') return 'other'
  if (FOLD_ONLY.test(nb)) {
    const lines = /\+(\d+)lines?\]/i.exec(nb)
    if (lines) return Math.abs(Number(lines[1]) - text.split('\n').length) <= 1 ? 'ours' : 'other'
    const chars = /(\d+)chars?\]/i.exec(nb)
    if (chars) return Math.abs(Number(chars[1]) - text.length) <= Math.max(5, text.length * 0.02) ? 'ours' : 'other'
    return Buffer.byteLength(text) > 800 ? 'ours' : 'other'
  }
  const p = makeProbes(text)
  const tol = Math.max(2, Math.floor(nm.length * 0.01))
  if (nb === nm) return 'ours'
  if (nb.startsWith(p.head) && nb.endsWith(p.tail) && Math.abs(nb.length - nm.length) <= tol) return 'ours'
  if (nb.includes(p.head) || nb.includes(p.tail) || /\[Pasted(text|Content)/i.test(nb)) return 'extra'
  return 'other'
}

/** Occurrences of the probes in a transcript region (used against a pre-send baseline). */
export function transcriptCount(above: string, p: Probes): number {
  const t = stripWs(above)
  return p.head === p.tail ? count(t, p.head) : count(t, p.head) + count(t, p.tail)
}

/**
 * Classify one capture.
 * @param baseline transcriptCount() of the pre-send capture (so earlier identical messages don't
 *   count as a submission). Pass 0 if unknown.
 */
export function classify(cli: TargetCli, pane: string, p: Probes, baseline = 0): BoxState {
  const box = inputBox(cli, pane)
  if (!box) return 'NOBOX'
  if (boxHasMessage(box.text, p)) return 'IN_BOX'
  if (queuedHasMessage(box.above, p)) return 'QUEUED'
  if (transcriptCount(box.above, p) > baseline) return 'SUBMITTED'
  return 'EMPTY'
}

/**
 * Claude Code 2.1.x queue hint, drawn right under each queued message above the input box
 * (grey, not dim): "ctrl+x ctrl+s to send now". The box itself then shows only the dim
 * placeholder "Press up to edit queued messages" (dropped by stripStyled).
 */
const QUEUE_HINT = /ctrl\+x ctrl\+s to send now|edit queued messages/i
/** Spinner line right above the box while a turn runs: "✢ Bunning… ", "· Working… (esc …)". */
const SPINNER = /^\s*[·✢✳✶✻✽*]\s+\S.*…/
const BUSY_FOOTER = /esc to interrupt/i

function nonBlank(lines: string[]): string[] {
  return lines.filter(l => l.trim() !== '')
}

/**
 * Whether our message sits in the queued block at the bottom of the transcript: the queue hint
 * is among the last few non-blank lines above the box, and our probe is within the block that
 * ends at the last hint.
 */
export function queuedHasMessage(above: string, p: Probes): boolean {
  const ls = nonBlank(above.split('\n'))
  let h = -1
  for (let i = ls.length - 1; i >= Math.max(0, ls.length - 4); i--) {
    if (QUEUE_HINT.test(ls[i])) { h = i; break }
  }
  if (h < 0) return false
  // the queued message: "❯ first line" + indented continuation lines, right before the hint
  let start = h - 1
  while (start >= 0 && !/^\s*[❯>]/.test(ls[start]) && /^\s/.test(ls[start])) start--
  if (start < 0 || !/^\s*[❯>]/.test(ls[start])) return false
  const block = stripWs(ls.slice(start, h).join('\n'))
  return block.includes(p.head) || block.includes(p.tail)
}

/** Non-blank lines right above the box searched for the spinner (M7: other lines get drawn under it) */
export const SPINNER_SCAN_LINES = 4

/**
 * Whether the target is in the middle of a turn: a spinner line among the last
 * SPINNER_SCAN_LINES non-blank lines above the box, OR "esc to interrupt" in the footer.
 * (2026-11-04, M7: in a 12 s turn the spinner was never the LAST line above the box — tool output /
 * tips are drawn under it — and one frame had the spinner without the footer; either signal counts.)
 */
export function detectBusy(cli: TargetCli, pane: string): boolean {
  const box = inputBox(cli, pane)
  if (!box) return false
  const below = pane.split('\n').slice(-6).join('\n')
  if (BUSY_FOOTER.test(below)) return true
  if (cli !== 'claude') return false
  return nonBlank(box.above.split('\n')).slice(-SPINNER_SCAN_LINES).some(l => SPINNER.test(l))
}

/**
 * Claude's end-of-turn summary line: "✻ Sautéed for 1s · done 6:14 AM", "✻ Worked for 1m 5s".
 * (The running spinner reads "✻ Sautéing… (3s · …)": it has the ellipsis, this one never does.)
 */
const TURN_DONE = /^\s*✻\s+\S+ for \d+[hms]\b/

/**
 * Number of end-of-turn lines on the screen. Response end is "this count went up versus the
 * pre-send capture" — never anchored on our message text: a long paste shows as a
 * `[Pasted text #N +k lines]` fold, so a text anchor finds an OLD turn line and ends at once (M7).
 */
export function turnDoneCount(pane: string): number {
  return pane.split('\n').filter(l => TURN_DONE.test(l) && !l.includes('…')).length
}

/** Baseline transcript count from a capture (box-less captures: whole pane). */
export function baselineCount(cli: TargetCli, pane: string, p: Probes): number {
  const box = inputBox(cli, pane)
  return transcriptCount(box ? box.above : pane, p)
}

/**
 * @internal
 * A confirmation/selection dialog is showing: inside what parses as the box (a dialog drawn
 * between rules), or anywhere at the bottom of the screen when no box parses.
 */
export function dialogOpen(cli: TargetCli, pane: string): boolean {
  const box = cli === 'other' ? null : inputBox(cli, pane)
  // in a parsed box the first line is the prompt line: "❯ 1. fix it" is a message, not a menu
  return box ? detectDialog(box.text, true) : detectDialog(pane)
}

/** Whether a queued-message block (Claude's "ctrl+x ctrl+s to send now") sits right above the box. */
export function queueShown(cli: TargetCli, pane: string): boolean {
  const box = inputBox(cli, pane)
  if (!box) return false
  return nonBlank(box.above.split("\n")).slice(-8).some(l => QUEUE_HINT.test(l))
}
