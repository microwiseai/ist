/**
 * noise — noise-reduction primitives (pure, no I/O).
 *
 * Three concerns, all unit-testable in isolation:
 *   A) Stabilization / dwell  — evaluateStabilization(): only treat a session as
 *      a *settled* prompt once its (activity-free) screen has been continuously
 *      blocked for `stabilizeMs`. Transient / rendering / actively-running
 *      screens never settle → they never trigger an approval attempt or an
 *      escalation. Kills the "worker is clearly running but smon misreads it as a
 *      prompt" false positives.
 *   B) Approver grace         — shouldEmitAfterGrace(): a *soft* (non-critical)
 *      escalation is only emitted once the prompt has stayed continuously blocked
 *      past `approverGraceMs`. If an approver (smon's own auto-approve, or an
 *      external sbot approver) resolves the prompt within that window, the
 *      waiting state clears, `blockedSince` resets, and the escalation is
 *      suppressed entirely → no duplicate manager pings.
 *   C) Burst coalescing       — Coalescer: fold multiple soft escalations inside a
 *      short window into a single "N sessions waiting" digest.
 *      ⚠️ DEFERRED — NOT implemented in this integration. A) dwell and B) grace
 *      ship and operate independently; coalescing is a follow-up. monitor.ts
 *      `emitEscalation` emits per-session for now (no digest wrapper). Tracked
 *      separately from this WIP integration.
 *
 * Severity contract (shared with smon-approval): 'critical' escalations
 * (dangerous DENY, tripped safety circuit) bypass every gate here and are sent
 * immediately. Only 'manual' / 'routine' escalations are subject to dwell / grace
 * / coalescing.
 *
 * ⚠️ DEFERRED — CLI wiring: the (A) dwell and (B) grace gates default to OFF in
 * core (stabilizeMs=0 / approverGraceMs=0 → legacy behaviour). Enabling them by
 * default requires the smon CLI to inject stabilizeMs / approverGraceMs /
 * hasApproverAttached into MonitorOptions. That wiring is intentionally out of
 * scope for this integration; the gates are backward-compatible until then.
 */

/**
 * Markers that indicate the CLI is *actively working* (not blocked on a prompt).
 * These are the inverse of `normalizeWaitingSignature`'s churn strippers: their
 * PRESENCE means "do not treat this as a settled prompt".
 *
 * They are matched ONLY against the live status region at the bottom of the
 * pane (see activeRegion()), never the whole scrollback: tool output / prose
 * above ("The fix is now working.", a "⣿⣿⣀ 50%" progress bar, an old
 * "⎿ Running…") must not mask a prompt below it. Each marker is anchored to the
 * *shape* of a status line, not just a word.
 */
const ACTIVE_MARKERS: RegExp[] = [
  // Footer: Claude/others show this only while a turn is running
  /\besc to interrupt\b/i,
  /\bctrl\+c to (?:stop|interrupt|cancel)\b/i,
  // Progress status line: the verb STARTS the line (after an optional tree /
  // spinner glyph) and ends in an ellipsis — "⎿  Running…", "⣾  Generating...".
  // Prose like "The fix is now working." never matches.
  /^\s*(?:[⎿│•●○◐◓◑◒✢✳✶✷✻✽·*⠀-⣿]\s*)*(?:running|executing|thinking|working|compiling|building|installing|fetching|generating|processing|loading)\b[^\n]{0,40}?(?:…|\.\.\.)/im,
  // A lone braille spinner frame leading a line ("⣾ Generating"), not a bar
  // of braille blocks ("Progress ⣿⣿⣿⣀ 50%").
  /^\s*[⠁-⣿](?![⠀-⣿])\s+\S/m,
]

/**
 * Claude's spinner status line "✢ Osmosing… (11m 42s · ↓ 50.1k tokens)". Specific
 * enough (glyph + ellipsis + elapsed counter) to be searched in a wider window
 * than the generic markers: a todo list may sit between it and the input box.
 */
const SPINNER_STATUS_LINE = /^\s*[✢✳✶✷✻✽·*]\s+\S[^\n]*…\s*\(\d+[smh]/m
const SPINNER_STATUS_TAIL_LINES = 15

/** Input-box separator line (Claude/codex draw a long horizontal rule). */
const BOX_SEPARATOR = /^\s*[─━]{8,}/
/** How far from the bottom the input box (its top separator) may start. */
const BOX_SEARCH_LINES = 10
/** Non-empty lines above the box / at the bottom that form the live status region. */
const STATUS_LINES = 3

/**
 * The live status region of a pane: where a running agent draws its spinner /
 * "Running…" line and its footer. With an input box (separator rules near the
 * bottom): the few non-empty lines right above the box's top rule, plus the box
 * and footer. Without one: the last few non-empty lines. Pure.
 */
export function activeRegion(screen: string): string {
  const lines = screen.replace(/\s+$/, '').split('\n')
  let boxTop = -1
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - BOX_SEARCH_LINES); i--) {
    if (BOX_SEPARATOR.test(lines[i])) boxTop = i
  }
  const above = boxTop >= 0 ? lines.slice(0, boxTop) : lines
  const below = boxTop >= 0 ? lines.slice(boxTop) : []
  const status: string[] = []
  for (let i = above.length - 1; i >= 0 && status.length < STATUS_LINES; i--) {
    if (above[i].trim()) status.unshift(above[i])
  }
  return [...status, ...below].join('\n')
}

/**
 * Does the screen look like the agent is actively running (spinner / "esc to
 * interrupt" / progress status line) — judged from the live status region at
 * the bottom only? When true (and no prompt affordance is visible) the screen is
 * NOT a settled prompt. Pure.
 */
export function looksActive(screen: string): boolean {
  if (!screen) return false
  const region = activeRegion(screen)
  if (ACTIVE_MARKERS.some((re) => re.test(region))) return true
  const wide = screen.split('\n').slice(-SPINNER_STATUS_TAIL_LINES).join('\n')
  return SPINNER_STATUS_LINE.test(wide)
}

export interface StabilizationInput {
  now: number
  /** Stable content signature of the current screen (churn already stripped). */
  sig: string
  /** True when the screen shows active-work markers (spinner / running). */
  active: boolean
  /** Stored: when the current continuously-blocked episode began (null = none). */
  blockedSince: number | null
  /** Stored: signature at the start of the current blocked episode (null = none). */
  blockedSig: string | null
  /** Dwell threshold in ms. <= 0 disables dwell (immediate settle = legacy). */
  stabilizeMs: number
}

export type StabilizationKind =
  /** Active work detected → not a prompt; caller must clear blocked state. */
  | 'active'
  /** Blocked but not yet stable long enough → hold (do nothing). */
  | 'settling'
  /** Blocked & stable past the threshold → real prompt; proceed. */
  | 'settled'

export interface StabilizationOutcome {
  kind: StabilizationKind
  /** New value the caller should store for blockedSince. */
  blockedSince: number | null
  /** New value the caller should store for blockedSig. */
  blockedSig: string | null
  /** How long the screen has been continuously blocked (ms). */
  stableForMs: number
}

/**
 * Decide whether a waiting screen has stabilized into a real, settled prompt.
 * Pure. The caller stores the returned blockedSince/blockedSig back onto its
 * per-session state and acts on `kind`:
 *   - 'active'   → clear blocked state, treat as working (no prompt handling)
 *   - 'settling' → hold (wait for more polls)
 *   - 'settled'  → proceed to approval / escalation handling
 */
export function evaluateStabilization(i: StabilizationInput): StabilizationOutcome {
  // Dwell disabled → behave exactly as before (immediate settle, no active gate).
  if (i.stabilizeMs <= 0) {
    return { kind: 'settled', blockedSince: i.now, blockedSig: i.sig, stableForMs: Infinity }
  }

  // Active work → not a prompt. Reset the episode.
  if (i.active) {
    return { kind: 'active', blockedSince: null, blockedSig: null, stableForMs: 0 }
  }

  // First blocked observation, or the prompt content changed → (re)start the timer.
  if (i.blockedSig === null || i.blockedSig !== i.sig) {
    return { kind: 'settling', blockedSince: i.now, blockedSig: i.sig, stableForMs: 0 }
  }

  const stableForMs = i.blockedSince != null ? i.now - i.blockedSince : 0
  if (stableForMs >= i.stabilizeMs) {
    return { kind: 'settled', blockedSince: i.blockedSince, blockedSig: i.sig, stableForMs }
  }
  return { kind: 'settling', blockedSince: i.blockedSince, blockedSig: i.sig, stableForMs }
}

/* ────────────────────────────────────────────────────────────────────────────
 * (D) Idle-settle debounce  — idle-settle notification gating (pure, no I/O).
 *
 * Problem: a "thinking" spinner makes the server flap the primary state between
 * active(working) and idle every second. A naive "notify on transition to idle"
 * both (a) spams the manager during the flap and (b) fires before the worker has
 * actually finished. We want exactly ONE "Ready for input" per task completion:
 *   - notify only once idle has held *continuously* for `idleSettleMs` (debounce
 *     the flap — brief active flickers reset the idle timer),
 *   - notify at most once per idle episode (disarm after firing),
 *   - re-arm only after the worker does *meaningful* work again — working held
 *     continuously for `workingRearmMs` — so the next task completion fires anew
 *     while flap-length active flickers (< workingRearmMs) never re-arm.
 *
 * `idleArmed` starts false: a worker that is merely idle at startup (no observed
 * work) never pings; only a work→settle cycle does.
 * ──────────────────────────────────────────────────────────────────────────── */

/** Minimal state union (kept local to avoid a monitor.ts <-> noise.ts cycle). */
export type IdleSettleState = 'idle' | 'working' | 'waiting' | 'stopped'

export interface IdleSettleInput {
  now: number
  state: IdleSettleState
  /** Stored: when the current continuous-idle episode began (null = not idle). */
  idleSince: number | null
  /** Stored: when the current continuous-working run began (null = not working). */
  workSince: number | null
  /** Stored: whether a settled idle is currently allowed to fire a notification. */
  idleArmed: boolean
  /** Continuous idle required before firing. <= 0 disables idle notifications. */
  idleSettleMs: number
  /** Continuous working required to re-arm the next idle notification. */
  workingRearmMs: number
}

export interface IdleSettleOutcome {
  /** Emit the idle "Ready for input" notification now. */
  notify: boolean
  /** New value the caller should store for idleSince. */
  idleSince: number | null
  /** New value the caller should store for workSince. */
  workSince: number | null
  /** New value the caller should store for idleArmed. */
  idleArmed: boolean
}

/**
 * Decide whether a settled-idle notification should fire this poll, and return
 * the updated debounce state. Pure. The caller stores idleSince/workSince/
 * idleArmed back onto its per-session state and sends the notification when
 * `notify` is true.
 */
export function evaluateIdleSettle(i: IdleSettleInput): IdleSettleOutcome {
  const { now, state, idleSettleMs, workingRearmMs } = i
  let { idleSince, workSince, idleArmed } = i

  // Feature disabled → never notify, leave state inert.
  if (idleSettleMs <= 0) {
    return { notify: false, idleSince, workSince, idleArmed }
  }

  if (state === 'working') {
    // Meaningful work breaks any idle streak and, once sustained, re-arms.
    idleSince = null
    if (workSince === null) workSince = now
    if (!idleArmed && now - workSince >= workingRearmMs) idleArmed = true
    return { notify: false, idleSince, workSince, idleArmed }
  }

  if (state === 'idle') {
    // Continuous idle accumulates; an armed, settled idle fires exactly once.
    workSince = null
    if (idleSince === null) idleSince = now
    if (idleArmed && now - idleSince >= idleSettleMs) {
      // Fire and disarm — one ping per idle episode until re-armed by work.
      return { notify: true, idleSince, workSince: null, idleArmed: false }
    }
    return { notify: false, idleSince, workSince: null, idleArmed }
  }

  // 'waiting' / 'stopped': neither settled-idle nor progress. Break the idle
  // streak (a prompt mid-task is not "ready for input"), but preserve arming and
  // accumulated work so a prompt in the middle of a task doesn't lose the re-arm.
  // 'stopped' (agent gone) additionally clears the work streak.
  idleSince = null
  if (state === 'stopped') workSince = null
  return { notify: false, idleSince, workSince, idleArmed }
}

/** Escalation severity, shared with smon-approval's ApprovalResult. */
export type EscalationSeverity = 'critical' | 'manual' | 'routine'

/**
 * (B) Should a soft escalation be emitted now, given how long the prompt has been
 * continuously blocked? Critical escalations always emit. Others must clear the
 * approver-grace window first (so a fast auto-approve / external approver can
 * resolve the prompt before we ping the manager). Pure.
 *
 * @param blockedForMs continuous blocked duration (now - blockedSince)
 */
export function shouldEmitAfterGrace(
  severity: EscalationSeverity,
  blockedForMs: number,
  approverGraceMs: number
): boolean {
  if (severity === 'critical') return true
  if (approverGraceMs <= 0) return true // grace disabled → legacy immediate emit
  return blockedForMs >= approverGraceMs
}

/* ────────────────────────────────────────────────────────────────────────────
 * (E) Prompt-signal gate — "no confirmed prompt affordance → not a prompt".
 *
 * The detection server sometimes reports primary='waiting' for a screen that is
 * plainly a running tool (`⎿ Running…`, spinner `✢ Osmosing… (11m 42s …)`,
 * footer `esc to interrupt`) or tool output with the empty `❯` input box. On
 * 2026-09-26, 200 of 204 "Unparseable/unknown permission prompt" escalations were
 * exactly that. The dwell gate (A) would catch them but is off unless the CLI
 * wires stabilizeMs — and with dwell off evaluateStabilization() never even
 * looks at `active`.
 *
 * classifyWaitingScreen() is independent of dwell:
 *   'prompt'  → a CONFIRMED approval/question affordance is visible near the
 *               bottom (numbered menu with cursor, "Do you want…", "Allow once",
 *               codex "Would you like…"/"› 1. Yes", agy "Run this command?", …).
 *               Always wins over active markers → never miss a real prompt.
 *   'active'  → no prompt affordance AND active-work markers → the agent is
 *               running; treat as working (no approver call, no escalation).
 *   'unknown' → neither. No approver call (it would only say "unparseable");
 *               only the long waiting-threshold safety net may alert, once per
 *               distinct screen (backstop for prompt UIs we don't know yet).
 * ──────────────────────────────────────────────────────────────────────────── */

/**
 * Mirror of smon-approval `screenState.ts` VISIBLE_MENU_PATTERNS (the menus the
 * approver can act on). Every screen the approver would treat as an actionable
 * menu must reach it, so these are all prompt signals here too. smon-core does
 * not depend on smon-approval, so the list is mirrored; the
 * noiseFix test "(LOW-3) approver pattern sync" reads the approver's source and
 * fails when the two drift.
 *
 * One intentional deviation: the approver matches /Esc to cancel/i, but here it
 * is case-sensitive (see PROMPT_SIGNALS) because agy's lowercase
 * "esc to cancel" is its BUSY footer. Listed in APPROVER_PATTERN_DEVIATIONS.
 */
export const APPROVER_VISIBLE_MENU_PATTERNS: RegExp[] = [
  /❯\s*\d*\.?\s*Yes/i, // "❯ 1. Yes" or "❯ Yes"
  /^\s*❯?\s*\d+\.\s+(Yes|No)\b/im, // numbered menu, cursor optional: "  1. Yes" / "❯ 2. No"
  /Do you want to (?:proceed|run|make|create|edit|update|allow|continue)/i,
  /\(y\/n\)|\[y\/N\]|\[Y\/n\]|\byes\/no\b/i,
  /Allow once|Always allow|Don'?t allow/i,
]

/** Approver patterns deliberately NOT mirrored verbatim (source → reason). */
export const APPROVER_PATTERN_DEVIATIONS: Record<string, string> = {
  'Esc to cancel/i': "mirrored case-sensitively: agy's lowercase 'esc to cancel' is a busy footer",
}

/**
 * STRONG prompt signals: UI chrome only an interactive menu / approval box
 * draws (cursor on a numbered option, "Esc to cancel", "Allow once", codex/agy
 * approval text …). They win anywhere in the last PROMPT_TAIL_LINES lines, even
 * on a screen that looks active.
 */
const STRONG_PROMPT_SIGNALS: RegExp[] = [
  APPROVER_VISIBLE_MENU_PATTERNS[0], // "❯ 1. Yes" / "❯ Yes"
  APPROVER_VISIBLE_MENU_PATTERNS[1], // numbered Yes/No menu, cursor optional
  APPROVER_VISIBLE_MENU_PATTERNS[4], // Allow once / Always allow / Don't allow
  // Numbered option menu with a cursor (Claude ❯, codex ›, gemini ●, others > ▸ → ➜ ▶ ❱)
  /^\s*[❯›▸>●→➜▶❱]\s*\d+[.)]\s+\S/m,
  // inquirer / prompts-style list: "? Which template? (Use arrow keys)"
  /\(Use arrow keys\)/i,
  // A CLI explicitly waiting on the user (NOT a busy marker)
  /\bWaiting for (?:user )?(?:input|confirmation)\b/i,
  /\bDo you trust\b/i,
  // Claude prompt footers (case-sensitive: agy's lowercase "esc to cancel" is a BUSY marker)
  /Esc to cancel/,
  /Enter to (?:select|confirm)/,
  /\bAllow execution of\b/i, // gemini: "Allow execution of: 'git status, npm test, …'?"
  // agy
  /Run this command\?/i,
  /Requesting permission for:/i,
  // codex
  /Press enter to confirm/i,
  /\bconfirm with .+ enter\b/i,
  /\byes \(y\)/i,
  // aider: "Run shell command? (Y)es/(N)o/(D)on't ask again [Yes]:"
  /\(Y\)es\s*\/\s*\(N\)o/i,
]

/**
 * WEAK prompt signals: question wording that also shows up in tool output and
 * prose ("Do you want to continue? [Y/n] Y" in an apt log, "press Enter when
 * prompted" in a README). On a screen that is NOT active they count anywhere in
 * the tail (unchanged behaviour). On an ACTIVE screen they only count on the
 * prompt-candidate line — see promptCandidate() / CANDIDATE_SIGNALS.
 */
const WEAK_PROMPT_SIGNALS: RegExp[] = [
  APPROVER_VISIBLE_MENU_PATTERNS[2], // Do you want to (proceed|run|…)
  APPROVER_VISIBLE_MENU_PATTERNS[3], // (y/n) [y/N] [Y/n] yes/no
  /\bPress (?:Enter|any key)\b/i,
  /\bDo you want to\b/i,
  /\bWould you like to\b/i,
  /\bAllow\b[^\n?]{0,160}\?/, // "Allow command?", "Allow Bash tool?", long gemini command lists
  /\(y\/n\)|\[y\/n\]|\[Y\]es|\byes\/no\b/i,
  // Trailing default-answer prompt: "Continue? [Yes]:", "Create new file? [Y]:"
  /\[(?:Yes|No|Y|N|y|n)\]:?\s*$/m,
]

/** Every prompt signal (strong + weak) — the union the approver mirror must be part of. */
export const PROMPT_SIGNALS: RegExp[] = [...STRONG_PROMPT_SIGNALS, ...WEAK_PROMPT_SIGNALS]

/** Lines from the bottom of the pane in which a live prompt must appear. */
const PROMPT_TAIL_LINES = 25

/** Prose bullets (Claude ● / ⏺, gemini ✦): a line starting with one is assistant text, not a prompt. */
const PROSE_BULLET = /^\s*[●⏺✦]\s/

/** Lines that belong to the agent's live status, not to tool output. */
const STATUS_LINE: RegExp[] = [
  SPINNER_STATUS_LINE,
  /^\s*[⠁-⣿](?![⠀-⣿])\s+\S/, // lone braille spinner frame
  /\besc to (?:interrupt|cancel)\b/i,
  /\bctrl\+c to (?:stop|interrupt|cancel)\b/i,
  // Claude chrome under the spinner: "⎿  Tip: Did you know …?" (often with a \xa0)
  /^\s*⎿\s*Tip:/,
  // Claude queued-input chrome
  /\bPress up to edit queued messages\b/i,
  /\bctrl\+x ctrl\+s to send now\b/i,
]

function splitAtBox(screen: string): { above: string[]; hasBox: boolean } {
  const lines = screen.replace(/\s+$/, '').split('\n')
  let boxTop = -1
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - BOX_SEARCH_LINES); i--) {
    if (BOX_SEPARATOR.test(lines[i])) boxTop = i
  }
  return { above: boxTop >= 0 ? lines.slice(0, boxTop) : lines, hasBox: boxTop >= 0 }
}

export interface PromptCandidate {
  /** The last line of output above the live status (spinner / footer / input box). */
  line: string
  /** It sits inside a Claude tool-output block (a '⎿' line above it before any prose bullet). */
  inToolOutput: boolean
}

/**
 * The line a blocked tool would be prompting on: the last non-empty line above
 * the input box, after dropping trailing agent status lines (spinner, footer).
 * null when there is none or it is assistant prose (● / ✦ bullet). Pure.
 */
export function promptCandidate(screen: string): PromptCandidate | null {
  if (!screen) return null
  const { above } = splitAtBox(screen)
  let i = above.length - 1
  // Claude draws its spinner status line BELOW the running tool's output; anything
  // under it (the "⎿ Tip: …?" line, queued user messages "❯ …?", the todo list)
  // is chrome/input, never the tool's prompt. Take the candidate from above it.
  for (let k = i; k >= Math.max(0, above.length - SPINNER_STATUS_TAIL_LINES); k--) {
    if (SPINNER_STATUS_LINE.test(above[k])) { i = k - 1; break }
  }
  while (i >= 0 && (!above[i].trim() || STATUS_LINE.some((re) => re.test(above[i])))) i--
  if (i < 0) return null
  const line = above[i]
  if (PROSE_BULLET.test(line)) return null
  let inToolOutput = /⎿/.test(line)
  for (let j = i - 1; j >= Math.max(0, i - 20) && !inToolOutput; j--) {
    if (/⎿/.test(above[j])) inToolOutput = true
    else if (PROSE_BULLET.test(above[j]) && !/^\s*[●⏺]\s+\w+\(/.test(above[j])) break
  }
  return { line, inToolOutput }
}

/**
 * Interactive tty prompts a tool can block on (git credentials, sudo, ssh
 * passphrase, "Press Enter", ssh host-key "(yes/no)?", an unanswered [Y/n]),
 * matched on the prompt-candidate line only — an answered "[Y/n] Y" or a
 * "password:" key in the middle of YAML output is not a prompt.
 */
const TTY_PROMPT_SIGNALS: RegExp[] = [
  /password[^\n]*:\s*$/i, // "[sudo] password for crimson:", "Password for 'https://…':"
  /\bUsername for\b[^\n]*:\s*$/i,
  /passphrase[^\n]*:\s*$/i, // "Enter passphrase for key '/home/x/.ssh/id_ed25519':"
  /^\s*(?:⎿\s*)?Press (?:Enter|any key)\b/i,
  /\(yes\/no(?:\/\[fingerprint\])?\)\?\s*$/i,
  /\[(?:Y\/n|y\/N|y\/n|Y\/N)\]:?\s*$/,
  /\((?:y|y\/n|Y\/n|y\/N|yes\/no)\)\s*[:?]?\s*$/,
]
/**
 * Generic "the tool's last output line is a question / input request":
 * "Enter OTP code:", "Paste your token:", bash select "#?". Only inside a Claude
 * tool-output block ('⎿'), where the last line of a still-running tool that
 * ends in ':' / '?' is almost always the tool waiting on input.
 */
const TOOL_INPUT_LINE = /^\s*(?:⎿\s*)?(?:#\?|\S[^\n]{0,100}[:?])\s*$/
/** Claude's collapsed-output marker "… +26 lines (ctrl+o to expand)": finished/truncated output, never a live prompt. */
const COLLAPSED_OUTPUT = /\(ctrl\+o to expand\)/

/**
 * Is the prompt-candidate line an interactive tty prompt? `active` = the screen
 * looks active; on an idle Claude screen (input box, not active) the tool has
 * finished, so its output is history, not a live prompt. Pure.
 */
export function hasTtyPrompt(screen: string, active: boolean = looksActive(screen)): boolean {
  const c = promptCandidate(screen)
  if (!c) return false
  const { hasBox } = splitAtBox(screen)
  if (hasBox && !active) return false
  if (TTY_PROMPT_SIGNALS.some((re) => re.test(c.line))) return true
  return c.inToolOutput && active && !COLLAPSED_OUTPUT.test(c.line) && TOOL_INPUT_LINE.test(c.line)
}

/**
 * One option of a numbered / lettered menu: "1. Keep local", "a) apply",
 * "→ 2. opus", "[1] fast", "│ 1. fast" (boxed gutter).
 */
const OPTION_LINE = /^\s*(?:│\s*)?(?:[❯›▸>●→➜▶❱]\s*)?(?:\d{1,2}[.)]|[a-zA-Z]\)|\[\d{1,2}\])\s+\S/
const OPTION_CURSOR = /^\s*(?:│\s*)?[❯›▸>→➜▶❱]/
/** Non-empty lines at the bottom (above any input box) searched for an option block. */
const OPTION_BLOCK_TAIL_LINES = 8

function indentOf(l: string): number {
  return l.replace(/^\s*│/, '').search(/\S/)
}

/**
 * A block of ≥2 option lines near the bottom of the pane — an unrecognised
 * menu (no cursor we know, no Yes/No wording) is still a menu. Option lines may
 * be separated by deeper-indented description lines.
 *
 * Assistant output is not a menu:
 *   - never on an agent busy screen (Claude spinner line / "esc to interrupt",
 *     gemini/agy lowercase "esc to cancel" footers);
 *   - the line right above the block (its header) must not be prose (● / ✦);
 *   - with an input box below (Claude idle screen) the block needs a cursor or
 *     a question header ('…?'); without one, a header ending in ':' / '?' or no
 *     header at all (the menu fills the pane) also counts.
 * Pure.
 */
export function hasOptionBlock(screen: string): boolean {
  if (!screen) return false
  const region = activeRegion(screen)
  if (SPINNER_STATUS_LINE.test(region) || /\besc to (?:interrupt|cancel)\b/.test(region)) return false
  const { above, hasBox } = splitAtBox(screen)
  const tail = above.filter((l) => l.trim()).slice(-OPTION_BLOCK_TAIL_LINES)
  const headerStart = above.filter((l) => l.trim()).length - tail.length
  const all = above.filter((l) => l.trim())
  let runStart = -1
  let count = 0
  let optIndent = 0
  let cursor = false
  const accept = (): boolean => {
    if (count < 2) return false
    const hIdx = headerStart + runStart - 1
    const header = hIdx >= 0 ? all[hIdx].replace(/^\s*│\s*/, '') : null
    if (header !== null && PROSE_BULLET.test(header)) return false
    if (cursor) return true
    const question = header !== null && /\?\s*(?:\([^)]*\))?\s*$/.test(header)
    if (hasBox) return question
    return header === null || question || /:\s*$/.test(header)
  }
  for (let i = 0; i < tail.length; i++) {
    const l = tail[i]
    if (OPTION_LINE.test(l)) {
      if (count === 0) { runStart = i; cursor = false }
      count++
      optIndent = indentOf(l)
      if (OPTION_CURSOR.test(l)) cursor = true
      continue
    }
    if (count > 0 && indentOf(l) > optIndent) continue // option description line
    if (accept()) return true
    count = 0
  }
  return accept()
}

/**
 * Is a confirmed approval / question affordance visible near the bottom of the
 * screen? Strong signals always; weak ones only on a non-active screen (on an
 * active one they need the prompt-candidate line — see classifyWaitingScreen).
 * Pure.
 */
export function hasPromptSignal(screen: string, active: boolean = looksActive(screen)): boolean {
  if (!screen) return false
  const tail = screen.split('\n').slice(-PROMPT_TAIL_LINES).join('\n')
  if (STRONG_PROMPT_SIGNALS.some((re) => re.test(tail))) return true
  if (!active && WEAK_PROMPT_SIGNALS.some((re) => re.test(tail))) return true
  return hasOptionBlock(screen)
}

export type WaitingScreenKind = 'prompt' | 'active' | 'unknown'

/**
 * Classify a server-reported 'waiting' screen. Pure. See (E) above.
 * A tty / input prompt on the last tool-output line promotes an otherwise
 * 'active' screen.
 */
export function classifyWaitingScreen(screen: string): WaitingScreenKind {
  const active = looksActive(screen)
  if (hasPromptSignal(screen, active)) return 'prompt'
  if (hasTtyPrompt(screen, active)) return 'prompt'
  return active ? 'active' : 'unknown'
}

/* ────────────────────────────────────────────────────────────────────────────
 * (F) Resubscribe alert gate — 'No server status … resubscribing' is logged
 * only; the manager is told once, when N consecutive resubscribes in a row got
 * no status (reset when any status arrives). Pure.
 * ──────────────────────────────────────────────────────────────────────────── */
export const RESUBSCRIBE_ALERT_AFTER = 5

export function shouldAlertResubscribe(consecutiveFailures: number, alreadyAlerted: boolean, threshold: number = RESUBSCRIBE_ALERT_AFTER): boolean {
  return !alreadyAlerted && consecutiveFailures >= threshold
}

/* ────────────────────────────────────────────────────────────────────────────
 * (E') Active-waiting backstop — the 'active' shortcut in (E) must never make a
 * waiting session silent forever. If the server keeps reporting 'waiting' and
 * the 'active' screen stays UNCHANGED for ACTIVE_STUCK_FACTOR × waitingThreshold,
 * the monitor alerts once for that screen.
 *
 * The signature drops everything that only proves the *agent UI* is alive:
 * Claude's whole spinner status line ("✢ Pushing… (12s · ↓ 1.12k tokens)" —
 * verb, elapsed and token counters all churn), spinner glyphs, elapsed / token
 * counters elsewhere. If only that churn changes while the rest of the screen
 * is identical, the tool underneath is stuck (e.g. blocked on a /dev/tty
 * prompt) → alert. A real run changes its output and re-arms the timer.
 * ──────────────────────────────────────────────────────────────────────────── */
export const ACTIVE_STUCK_FACTOR = 3

export function activeStuckSignature(screen: string): string {
  return screen
    .split('\n')
    .filter((l) => !SPINNER_STATUS_LINE.test(l))
    .map((l) =>
      l
        .replace(/[⠀-⣿✢✳✶✷✻✽◐◓◑◒◴◵◶◷]/g, '')
        .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '') // 00:12, 1:02:03 clocks
        .replace(/\b\d+(?:\.\d+)?\s*[smhk]\b/gi, '') // 45s, 2m, 1.2k
        .replace(/[↑↓]\s*[\d.]+\s*k?/g, '')
        .replace(/\btokens?\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter((l) => l.length > 0)
    .join('\n')
}

/* ────────────────────────────────────────────────────────────────────────────
 * (E'') Absolute cap — the last line of defence, independent of the screen and
 * of every classification above: when the server has reported 'waiting'
 * continuously for WAITING_HARD_CAP_FACTOR × waitingThreshold, the manager is
 * told once per continuous waiting episode. Pure.
 * ──────────────────────────────────────────────────────────────────────────── */
export const WAITING_HARD_CAP_FACTOR = 5

/**
 * Hysteresis for the waiting episode behind (E') and (E''): it ends only after
 * the server has reported non-'waiting' continuously for this long, so a
 * waiting<->working flap does not restart the backstop clocks every poll.
 */
export const WAITING_EPISODE_GAP_MS = 15_000

export function shouldAlertWaitingHardCap(
  now: number,
  serverWaitingSince: number | null,
  alreadyAlerted: boolean,
  waitingThreshold: number
): boolean {
  if (alreadyAlerted || serverWaitingSince === null) return false
  return now - serverWaitingSince >= WAITING_HARD_CAP_FACTOR * waitingThreshold
}
