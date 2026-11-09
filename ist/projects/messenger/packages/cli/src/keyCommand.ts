/**
 * `imessenger key <session> <key...> [--expect "<option text>"] [--force]`
 *
 * Presses keys in a session, in order. The caller reads the dialog on screen
 * and picks the keys itself. Nothing here assumes what an option means.
 *
 *  - A token that is a tmux key name (Up, Down, Enter, Escape, Tab, BSpace,
 *    Space, Home, End, PageUp, F1..F12, C-x, M-x, S-Up, …) is pressed as a key
 *    (`tmux send-keys`). Key names match case-insensitively (`enter` = Enter).
 *  - Every other token is typed as literal text (`tmux send-keys -l`).
 *  - No Enter is added.
 *
 * --expect "<text>" checks the screen right before the confirming key:
 *  1. The sequence has an Enter: before the FIRST Enter, the focused line
 *     (`❯` / `›`) must contain <text>.
 *  2. No Enter, and the last token is a number N (Claude Code confirms a
 *     digit immediately): before typing N, the option line `N.` must contain
 *     <text>.
 *  3. Otherwise: before the LAST token, the focused line must contain <text>.
 * Matching ignores case and collapses whitespace. The screen is polled briefly
 * so that a preceding arrow move has time to redraw. On mismatch the confirming
 * key and everything after it are NOT sent (exit 8, EXPECT_MISMATCH).
 *
 * --expect-command "<text>" (0.7.4): the dialog's command block (dialogParse.ts) must contain
 * <text>, compared with normalizeCommand (every whitespace and '│' removed, case-sensitive). It
 * is checked on the start screen (nothing sent on mismatch) and again before the confirming key,
 * together with --expect (both must pass). See commands.ts `key`.
 *
 * Pure logic + an injectable runner, so cli.ts stays thin and this is testable.
 */

import { execFile } from 'child_process'
import { promisify } from 'util'
import { parseArgs, LOG_VALUES } from './args.js'
import { normalizeCommand } from './dialogParse.js'
import { parseDialog, type DialogInfo } from '@ist/messenger-status'

export const EXIT_EXPECT_MISMATCH = 8

/** Printed on stderr by the deprecated approve / approve-key (stdout and exit codes unchanged) */
export const DEPRECATION_WARNING = (cmd: 'approve' | 'approve-key') =>
  `Warning: \`imessenger ${cmd}\` is deprecated and will be removed. Read the dialog on screen and use \`imessenger key <session> <key...> [--expect "<option text>"]\` instead.`

export const KEY_USAGE = 'Usage: imessenger key <session> <key...> [--expect "<option text>"] [--expect-command "<command text>"] [--force] [--from <session>] [--caller <name>]'
/** All value options of `key` (for the log pre-scan) */
export const KEY_VALUES = ['--expect', '--expect-command', ...LOG_VALUES]

// ── Token classification ────────────────────────────────────────────────────

/** Canonical tmux key names (looked up case-insensitively). */
const NAMED_KEYS = [
  'Up', 'Down', 'Left', 'Right',
  'Enter', 'Escape', 'Tab', 'BTab', 'BSpace', 'Space',
  'Home', 'End', 'PageUp', 'PageDown', 'PgUp', 'PgDn', 'PPage', 'NPage',
  'Insert', 'IC', 'Delete', 'DC',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
  'KPEnter', 'KP0', 'KP1', 'KP2', 'KP3', 'KP4', 'KP5', 'KP6', 'KP7', 'KP8', 'KP9',
]
const NAMED_LOOKUP = new Map(NAMED_KEYS.map((k) => [k.toLowerCase(), k]))

/** Keys that confirm the focused option. */
const CONFIRM_KEYS = new Set(['Enter', 'KPEnter', 'C-m', 'C-j'])

export type KeyToken =
  | { kind: 'key'; value: string } // tmux key name, canonicalized
  | { kind: 'text'; value: string } // literal text

/** Classify one token as a tmux key name or literal text. */
export function classifyToken(token: string): KeyToken {
  const named = NAMED_LOOKUP.get(token.toLowerCase())
  if (named) return { kind: 'key', value: named }

  // Modifier forms: C-x, M-x, S-x, C-M-x, … where x is one character or a key name
  const m = /^((?:[CMS]-)+)(.+)$/i.exec(token)
  if (m) {
    const mods = m[1].toUpperCase()
    const base = m[2]
    if ([...base].length === 1) return { kind: 'key', value: mods + base }
    const baseNamed = NAMED_LOOKUP.get(base.toLowerCase())
    if (baseNamed) return { kind: 'key', value: mods + baseNamed }
  }
  return { kind: 'text', value: token }
}

export function isConfirmKey(t: KeyToken): boolean {
  return t.kind === 'key' && CONFIRM_KEYS.has(t.value)
}

// ── Args ────────────────────────────────────────────────────────────────────

export interface KeyArgs {
  session: string
  tokens: KeyToken[]
  expect?: string
  /** Part of the dialog's command block (normalizeCommand: whitespace and '│' ignored, case-sensitive) */
  expectCommand?: string
  force: boolean
}

export function parseKeyArgs(args: string[]): KeyArgs | { error: string } {
  const p = parseArgs(args, { flags: ['--force'], values: KEY_VALUES })
  if ('error' in p) return p
  if (p.positional.length < 2) return { error: KEY_USAGE }
  const expect = p.values.get('--expect')
  if (expect !== undefined && normalize(expect) === '') {
    return { error: 'Option --expect requires non-empty text' }
  }
  const expectCommand = p.values.get('--expect-command')
  if (expectCommand !== undefined && normalizeCommand(expectCommand) === '') {
    return { error: 'Option --expect-command requires non-empty text' }
  }
  return {
    session: p.positional[0],
    tokens: p.positional.slice(1).map(classifyToken),
    ...(expect !== undefined ? { expect } : {}),
    ...(expectCommand !== undefined ? { expectCommand } : {}),
    force: p.flags.has('--force'),
  }
}

// ── Where the --expect check happens ────────────────────────────────────────

export interface ExpectPlan {
  /** Index of the token the check runs BEFORE */
  index: number
  /** focus: the focused line must match. option: line "N." must match */
  target: { type: 'focus' } | { type: 'option'; number: number }
}

export function planExpect(tokens: KeyToken[]): ExpectPlan {
  const enterIdx = tokens.findIndex(isConfirmKey)
  if (enterIdx >= 0) return { index: enterIdx, target: { type: 'focus' } }
  const last = tokens.length - 1
  const t = tokens[last]
  if (t.kind === 'text' && /^\d+$/.test(t.value)) {
    return { index: last, target: { type: 'option', number: Number(t.value) } }
  }
  return { index: last, target: { type: 'focus' } }
}

// ── Screen parsing ──────────────────────────────────────────────────────────

export function normalize(s: string): string {
  return s.replace(/\s+/g, ' ').trim().toLowerCase()
}

/** Strip box-drawing borders and surrounding whitespace from a screen line. */
function clean(line: string): string {
  return line.replace(/^[\s│┃|]+/, '').replace(/[\s│┃|]+$/, '')
}

const FOCUS_RE = /^[❯›]\s*\S/
const OPTION_RE = /^(?:[❯›]\s*)?(\d+)[.)]\s+\S/
/** Option number of a line already selected as an option line (also the '>' fallback lines) */
const OPTION_N_RE = /^(?:[❯›]\s*|>\s+)?(\d+)[.)]\s+\S/

/**
 * Windows claude draws the cursor as '>' (M6). A bare '>' line is also how the transcript shows
 * a user prompt, so '>' is never matched over the whole screen: only messenger-status 0.5.0
 * parseDialog's options, which are parsed inside the detected dialog region (live bottom). Used
 * only when no ❯ / › line exists, so Linux screens are judged exactly as before.
 */
function dialogMenu(screen: string): DialogInfo | null {
  try { return parseDialog(screen) } catch { return null }
}
const optionText = (o: { n: number | null; text: string; focused: boolean }) =>
  `${o.focused ? '> ' : ''}${o.n !== null ? `${o.n}. ` : ''}${o.text}`

/**
 * The focused option line (cursor ❯ / ›; Windows '>' inside the dialog, see dialogMenu). With
 * several cursor lines, a numbered one (`❯ 1. Yes`) wins over others. The last matching line
 * wins because the dialog is drawn at the bottom.
 */
export function findFocusLine(screen: string): string | undefined {
  const lines = screen.split('\n').map(clean)
  const focus = lines.filter((l) => FOCUS_RE.test(l))
  const numbered = focus.filter((l) => OPTION_RE.test(l))
  const hit = (numbered.length ? numbered : focus).at(-1)
  if (hit !== undefined) return hit
  const f = dialogMenu(screen)?.focused
  return f ? optionText(f) : undefined
}

/** Numbered option lines (`1. Yes`, `❯ 2. No`; Windows '>' dialog options as fallback). */
export function findOptionLines(screen: string): string[] {
  const lines = screen.split('\n').map(clean).filter((l) => OPTION_RE.test(l))
  if (lines.length || screen.split('\n').some((l) => FOCUS_RE.test(clean(l)))) return lines
  return (dialogMenu(screen)?.options ?? []).filter((o) => o.n !== null).map(optionText)
}

/** Option line `N.` (last occurrence). */
export function findOptionLine(screen: string, n: number): string | undefined {
  return findOptionLines(screen).filter((l) => Number(OPTION_N_RE.exec(l)?.[1]) === n).at(-1)
}

/** Lines around the focused line, used as "choices" when options are not numbered. */
function focusContext(screen: string, radius = 4): string[] {
  const lines = screen.split('\n').map(clean)
  let idx = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (FOCUS_RE.test(lines[i])) { idx = i; break }
  }
  if (idx < 0) return (dialogMenu(screen)?.options ?? []).map(optionText)
  return lines.slice(Math.max(0, idx - radius), idx + radius + 1).filter((l) => l !== '')
}

export interface ExpectResult {
  ok: boolean
  /** The line that was checked (focused line or option N), if found */
  line?: string
}

export function checkExpect(screen: string, expect: string, target: ExpectPlan['target']): ExpectResult {
  const line = target.type === 'focus' ? findFocusLine(screen) : findOptionLine(screen, target.number)
  return { ok: line !== undefined && normalize(line).includes(normalize(expect)), line }
}

/** stderr lines for a mismatch: what was checked, the focused line, the choices. */
export function mismatchMessages(
  screen: string,
  expect: string,
  plan: ExpectPlan,
  tokens: KeyToken[],
  target: string
): string[] {
  const what = plan.target.type === 'focus' ? 'focused line' : `option ${plan.target.number}`
  const blocked = tokens.slice(plan.index).map((t) => t.value).join(' ')
  const sent = tokens.slice(0, plan.index).map((t) => t.value).join(' ')
  const focus = findFocusLine(screen)
  const options = findOptionLines(screen)
  const choices = options.length ? options : focusContext(screen)
  const out = [
    `Expect mismatch in session '${target}': ${what} does not contain "${expect}"; not sent: ${blocked}`,
  ]
  if (sent) out.push(`  Already sent: ${sent}`)
  if (plan.target.type === 'option') {
    const l = findOptionLine(screen, plan.target.number)
    out.push(`  Option ${plan.target.number}: ${l ?? '(not found)'}`)
  }
  out.push(`  Focused: ${focus ?? '(no focused line found: ❯ / › / dialog >)'}`)
  if (choices.length) {
    out.push('  Choices:')
    for (const c of choices) out.push(`    ${c}`)
  }
  return out
}

// ── Runner ──────────────────────────────────────────────────────────────────

export interface KeyDeps {
  pressKey: (key: string) => Promise<void>
  typeText: (text: string) => Promise<void>
  capture: () => Promise<string>
  sleep: (ms: number) => Promise<void>
  /**
   * true: pressKey / typeText account into the event-log scope themselves (basic-messenger
   * primitives), so the caller must not account them again.
   */
  selfAccounting?: boolean
}

/** A refusal from the check right before the confirming key (dialog pin, --expect-command). */
export interface ConfirmFailure {
  exitCode: number
  reason: string
  messages: string[]
}

export interface RunOptions {
  expect?: string
  /**
   * Checked on the same capture as --expect, right before the confirming key (planExpect index),
   * whether or not --expect is given. null = pass. Polled like --expect; on timeout its failure
   * wins over an --expect mismatch, and the confirming key and later keys are not sent.
   */
  confirmCheck?: (screen: string) => ConfirmFailure | null
  /** Total time to wait for the expected text to appear (ms) */
  expectTimeoutMs?: number
  pollMs?: number
  /** Pause between keys so the TUI processes each one (ms) */
  interKeyMs?: number
}

export type RunResult =
  | { ok: true }
  | { ok: false; exitCode: number; messages: string[]; reason?: string; alreadySent?: string[] }

/**
 * Send tokens in order. With `expect` and/or `confirmCheck`, poll the screen before the planned
 * (confirming) token; if the checks never pass, stop and send nothing from there on.
 */
export async function runKeys(
  tokens: KeyToken[],
  deps: KeyDeps,
  target: string,
  opts: RunOptions = {}
): Promise<RunResult> {
  const { expect, confirmCheck, expectTimeoutMs = 1500, pollMs = 100, interKeyMs = 50 } = opts
  const plan = expect !== undefined || confirmCheck ? planExpect(tokens) : undefined
  const failure = (screen: string): RunResult | null => {
    const c = confirmCheck?.(screen) ?? null
    if (c) {
      const sent = tokens.slice(0, plan!.index).map((t) => t.value).join(' ')
      return { ok: false, ...c, messages: [...c.messages, `  Not sent: ${tokens.slice(plan!.index).map((t) => t.value).join(' ')}`, ...(sent ? [`  Already sent: ${sent}`] : [])] }
    }
    if (expect !== undefined && !checkExpect(screen, expect, plan!.target).ok) {
      return { ok: false, exitCode: EXIT_EXPECT_MISMATCH, reason: 'expect-mismatch', messages: mismatchMessages(screen, expect, plan!, tokens, target) }
    }
    return null
  }

  for (let i = 0; i < tokens.length; i++) {
    if (plan && i === plan.index) {
      if (i > 0) await deps.sleep(interKeyMs)
      const deadline = Date.now() + expectTimeoutMs
      let screen = await deps.capture()
      while (failure(screen) && Date.now() < deadline) {
        await deps.sleep(pollMs)
        screen = await deps.capture()
      }
      const f = failure(screen)
      // Keys before the stop stay sent (never undone: an undo key could be another choice)
      if (f) return i > 0 && !f.ok ? { ...f, alreadySent: tokens.slice(0, i).map((t) => t.value) } : f
    } else if (i > 0) {
      await deps.sleep(interKeyMs)
    }
    const t = tokens[i]
    if (t.kind === 'key') await deps.pressKey(t.value)
    else await deps.typeText(t.value)
  }
  return { ok: true }
}

// ── tmux binding (execFile: no shell, tokens passed verbatim) ───────────────

const execFileAsync = promisify(execFile)

/** Runs `tmux <args>` and returns stdout (injectable for argv tests). */
export type TmuxRunner = (args: string[]) => Promise<string>

const defaultTmuxRunner: TmuxRunner = async (args) => (await execFileAsync('tmux', args)).stdout

export function tmuxKeyDeps(tmuxSession: string, run: TmuxRunner = defaultTmuxRunner): KeyDeps {
  const t = `=${tmuxSession}:`
  return {
    pressKey: async (key) => { await run(['send-keys', '-t', t, key]) },
    typeText: async (text) => {
      // tmux parses an argv element ENDING in ';' as a command separator (the ';' is eaten, and a
      // trailing '\;' loses its '\'): send the body with -l and the trailing ';' run as hex bytes
      // (same as @ist/terminal-backend 0.4.0-beta.8).
      const m = /;+$/.exec(text)
      const body = m ? text.slice(0, m.index) : text
      if (body || !m) await run(['send-keys', '-t', t, '-l', '--', body])
      if (m) await run(['send-keys', '-t', t, '-H', ...Array<string>(m[0].length).fill('3b')])
    },
    capture: async () => run(['capture-pane', '-t', t, '-p']),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  }
}

/** basic-messenger ≥0.5.0 terminal primitives (backend-delegated; account themselves). */
export interface BackendKeyIo {
  sendKey(s: string, key: string): Promise<void>
  sendLiteral(s: string, text: string): Promise<void>
  capturePane(s: string): Promise<string>
}

/**
 * Windows (ConPTY): the same key / literal / capture operations through basic-messenger, which
 * delegates to @ist/terminal-backend (`m1` ↔ `ist--m1`, no supervisor auto-start, M10). Linux
 * keeps tmuxKeyDeps (argv unchanged).
 */
export function backendKeyDeps(tmuxSession: string, io: BackendKeyIo): KeyDeps {
  return {
    pressKey: (key) => io.sendKey(tmuxSession, key),
    typeText: (text) => io.sendLiteral(tmuxSession, text),
    capture: () => io.capturePane(tmuxSession),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    selfAccounting: true,
  }
}
