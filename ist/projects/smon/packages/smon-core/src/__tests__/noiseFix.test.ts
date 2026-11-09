/**
 * feat/noise-fix — reproductions from the 2026-09-26 audit/logs.
 *
 * (a) 'waiting' reports on running-tool screens reached the approver and
 *     produced "Unparseable/unknown permission prompt" (200/204 today).
 * (b) 'Waiting for Ns' duplicated a prompt that was already escalated /
 *     approved (safety-net dedup unseeded; running aftermath counted as waiting).
 * (c) 'No server status … resubscribing' was sent to the manager every 30s.
 * Plus missed-approval regressions: real prompts must still reach the approver.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ApprovalHandler, ApprovalResult } from '../monitor.js'
import { readFileSync, existsSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'
import {
  classifyWaitingScreen,
  hasPromptSignal,
  looksActive,
  activeRegion,
  shouldAlertResubscribe,
  APPROVER_VISIBLE_MENU_PATTERNS,
  APPROVER_PATTERN_DEVIATIONS,
  activeStuckSignature,
  shouldAlertWaitingHardCap,
  promptCandidate,
} from '../noise.js'

vi.mock('child_process', () => ({ execSync: vi.fn(() => '') }))
vi.mock('@ist/messenger-inbox', () => ({ InboxProcessor: class { start() {} stop() {} } }))
vi.mock('@ist/connection-config', () => ({
  getDetectionServer: vi.fn(() => 'http://localhost:3456'),
  getLoggedInUserId: vi.fn(() => 'test-user'),
}))
let statusCb: ((s: any) => void) | null = null
let subscribeCount = 0
vi.mock('@ist/detector-client', () => ({
  DetectionClient: class {
    isConnected = true
    onStatus(_n: string, cb: (s: any) => void) { statusCb = cb; subscribeCount++; return () => {} }
    onConnect(cb: () => void) { setTimeout(cb, 0) }
    onDisconnect() {}
    onError() {}
    getStatus() { return undefined }
    async connect() {}
    disconnect() {}
  },
}))

import { SessionMonitor } from '../monitor.js'
import { execSync } from 'child_process'

// ── Real screens (verbatim from smon logs 2026-09-26 / earlier) ──
const RUNNING_BASH = `     … +4 lines (ctrl+o to expand)
  Bash(cd /home/x/collector
      echo "=== collector status ==="; git status --short…)
  ⎿  Running…
✢ Osmosing… (11m 42s · ↓ 50.1k tokens)
────────────────────────────────────────
❯
────────────────────────────────────────
  ⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt`

const OUTPUT_THINKING = `      sed -n '1,20p' "$PUB/test/e2e.test.ts"; echo "...";…)
  ⎿  import { describe, it, expect } from 'vitest';
     … +48 lines (ctrl+o to expand)
✽ Bootstrapping… (13m 8s · ↓ 51.6k tokens · thinking)
────────────────────────────────────────
❯
────────────────────────────────────────
  ⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt`

// Screen truncated before the footer — spinner line alone must still count as active.
const SPINNER_NO_FOOTER = `● Two parts, all local.
  Bash(git -C "$BLOG" rev-parse HEAD)
* Whatchamacalliting… (12s · ↓ 507 tokens)
────────────────────────────────────────
❯`

const BASH_PROMPT = `● Bash(npm run build)
────────────────────────────────────────
 Bash command
   npm run build
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for npm run build commands
   3. No
 Esc to cancel · Tab to amend`

const WEB_SEARCH_PROMPT = `● Web Search("LinkedIn API versioning")
────────────────────────────────────────
 Tool use
   Web Search("LinkedIn API versioning")
   Claude wants to search the web for: LinkedIn API versioning
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for Web Search commands
   3. No
 Esc to cancel · Tab to amend`

const ASK_MENU = `  2. PR 생성
     push 후 두 repo에 대해 PR을 생성합니다.
  5. Type something.
────────────────────────────────────────
  6. Chat about this
Enter to select · ↑/↓ to navigate · Esc to cancel`

const CODEX_PROMPT = `Would you like to run the following command?
  $ git status
› 1. Yes, proceed (y)
  2. Yes, and don't ask again for this command (p)
  3. No, and tell Codex what to do differently (esc)
Press enter to confirm or esc to cancel`

const COPILOT_PROMPT = `│ Execute shell command
│ ls -la
│ Do you want to run this command?
│ ❯ 1. Allow once
│   2. Always allow
│   3. No, and tell Copilot what to do differently`

const AGY_PROMPT = `Requesting permission for: run_command
Run this command?
  git status
> 1. Yes, run command
  2. No
tab Amend · ctrl+e edit/expand command`

const AGY_BUSY = `⣾  Generating...
esc to cancel`

// Prompt rendered while a background shell / spinner line is still visible.
const PROMPT_WITH_ACTIVE_MARKERS = `✢ Osmosing… (1m 2s · ↓ 1.2k tokens)
  1 shell · esc to interrupt
 Do you want to proceed?
 ❯ 1. Yes
   2. No`

describe('(a) classifyWaitingScreen — pure', () => {
  it.each([
    ['running bash tool', RUNNING_BASH],
    ['tool output + thinking spinner', OUTPUT_THINKING],
    ['spinner line without footer', SPINNER_NO_FOOTER],
    ['agy generating (lowercase esc to cancel)', AGY_BUSY],
  ])('%s → active', (_n, screen) => {
    expect(classifyWaitingScreen(screen)).toBe('active')
  })

  it.each([
    ['claude bash permission', BASH_PROMPT],
    ['claude web search permission', WEB_SEARCH_PROMPT],
    ['AskUserQuestion menu', ASK_MENU],
    ['codex exec approval', CODEX_PROMPT],
    ['copilot approval box', COPILOT_PROMPT],
    ['agy run_command', AGY_PROMPT],
    ['prompt WITH active markers (prompt wins)', PROMPT_WITH_ACTIVE_MARKERS],
    ['legacy "Allow Bash tool?"', 'Allow Bash tool? Command: ls'],
    ['legacy [Y]es [N]o', 'Allow Read tool?\nPath: /x\n[Y]es [N]o'],
    ['trust folder', 'Do you trust the files in this folder?\n❯ 1. Yes, proceed\n  2. No, exit'],
  ])('MISSED-APPROVAL guard: %s → prompt', (_n, screen) => {
    expect(classifyWaitingScreen(screen)).toBe('prompt')
  })

  it('prompt affordance scrolled far above the bottom does not count', () => {
    const old = BASH_PROMPT + '\n' + Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n')
    expect(hasPromptSignal(old)).toBe(false)
  })

  it('static idle/output screen → unknown', () => {
    expect(classifyWaitingScreen('● Done. All tests pass.\n────\n❯\n────\n  ? for shortcuts')).toBe('unknown')
  })
})

// ── QA round (HIGH-1 / MEDIUM-2 / LOW-3) reproductions ──
const QA_REPRO_A = 'The fix is now working.\nApply edits? (Y)es/(N)o [Yes]:'
const QA_REPRO_B = 'Progress ⣿⣿⣿⣀ 50%\nContinue? [Yes]:'
const QA_REPRO_C = '  ⎿  Running…\n Do you proceed\n   1. Yes\n   2. No'
const AIDER_SHELL = 'Run shell command? (Y)es/(N)o/(D)on\'t ask again [Yes]:'
const AIDER_NEW_FILE = 'src/new.ts\nCreate new file? (Y)es/(N)o [Yes]:'
const GEMINI_MENU = `╭──────────────────────────────╮
│ ?  Shell git status          │
│ Allow execution?             │
│ ● 1. Yes, allow once         │
│   2. Yes, allow always ...   │
│   3. No (esc)                │
╰──────────────────────────────╯`
const GEMINI_LONG_ALLOW = "Allow execution of: 'cd /home/x/project && git status --short && npm run build && npm test -- --run && git log --oneline -5'?"

describe('QA HIGH-1: active is judged from the live status region only', () => {
  it.each([
    ['a) prose "working." + aider prompt', QA_REPRO_A],
    ['b) braille progress bar + [Yes]: prompt', QA_REPRO_B],
    ['c) old "⎿ Running…" + cursorless menu', QA_REPRO_C],
  ])('%s → prompt', (_n, screen) => {
    expect(classifyWaitingScreen(screen)).toBe('prompt')
  })

  it.each([
    ['prose ending in "working."', 'The fix is now working.\nAll good here.'],
    ['braille progress bar', 'Progress ⣿⣿⣿⣀ 50%\nstill here'],
    ['"Running…" scrolled above the status region', '  ⎿  Running…\nline 1\nline 2\nline 3\nline 4'],
    ['"esc … interrupt" prose far above', 'press esc to interrupt it\n' + Array.from({ length: 6 }, (_, i) => `out ${i}`).join('\n')],
  ])('not active: %s', (_n, screen) => {
    expect(looksActive(screen)).toBe(false)
  })

  it.each([
    ['running bash tool', RUNNING_BASH],
    ['tool output + thinking spinner', OUTPUT_THINKING],
    ['spinner line without footer', SPINNER_NO_FOOTER],
    ['agy generating', AGY_BUSY],
    ['bare "⎿ Running…" at the bottom', '● Bash(npm test)\n  ⎿  Running…'],
  ])('still active: %s', (_n, screen) => {
    expect(looksActive(screen)).toBe(true)
  })

  it('status region = lines just above the input box + box + footer', () => {
    const r = activeRegion(RUNNING_BASH)
    expect(r).toContain('Running…')
    expect(r).toContain('esc to interrupt')
    expect(r).not.toContain('Bash(cd')
  })
})

describe('QA MEDIUM-2 / LOW-3: prompt signals cover aider, gemini, cursorless menus', () => {
  it.each([
    ['aider run shell', AIDER_SHELL],
    ['aider create file', AIDER_NEW_FILE],
    ['generic [Yes]: default', 'Continue? [Yes]:'],
    ['cursorless numbered Yes/No menu', ' Proceed?\n   1. Yes\n   2. No'],
    ['gemini ● cursor menu', GEMINI_MENU],
    ['gemini long "Allow execution of"', GEMINI_LONG_ALLOW],
  ])('%s → prompt', (_n, screen) => {
    expect(classifyWaitingScreen(screen)).toBe('prompt')
  })

  // Every screen the approver treats as an actionable menu must reach it.
  it.each([
    ['❯ Yes', '❯ Yes'],
    ['cursorless "  2. No"', '  2. No'],
    ['Do you want to make', 'Do you want to make this edit to a.ts?'],
    ['[Y/n]', 'Proceed? [Y/n]'],
    ['Always allow', 'Always allow'],
    ['Esc to cancel', 'Esc to cancel · Tab to amend'],
  ])('approver visible-menu sample is a prompt signal: %s', (_n, screen) => {
    expect(hasPromptSignal(screen)).toBe(true)
  })
})

describe('QA LOW-3: approver pattern sync (smon-approval screenState.ts)', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const approverSrc = process.env.SMON_APPROVAL_SCREENSTATE
    ?? resolve(here, '../../../smon-approval/src/screenState.ts')
  it.skipIf(!existsSync(approverSrc))('every approver VISIBLE_MENU_PATTERN is mirrored in PROMPT_SIGNALS', () => {
    const src = readFileSync(approverSrc, 'utf-8')
    const block = src.match(/VISIBLE_MENU_PATTERNS[^=]*=\s*\[([\s\S]*?)\n\]/)
    expect(block).not.toBeNull()
    const approver = [...block![1].matchAll(/^\s*\/(.+)\/([a-z]*),/gm)].map((m) => `${m[1]}/${m[2]}`)
    expect(approver.length).toBeGreaterThan(0)
    const mirrored = new Set(APPROVER_VISIBLE_MENU_PATTERNS.map((r) => `${r.source}/${r.flags}`))
    const missing = approver.filter((p) => !mirrored.has(p) && !(p in APPROVER_PATTERN_DEVIATIONS))
    expect(missing).toEqual([])
  })
})

// ── QA round 2 reproductions ──
const TTY_BASE = "● Bash(git push origin main)\n  ⎿  Running…\n@@\n✢ Pushing… (12s · ↓ 1.12k tokens)\n────────────────────\n❯\n────────────────────\n  ⏵⏵ accept edits on · esc to interrupt"
const TTY_USERNAME = TTY_BASE.replace('@@', "Username for 'https://github.com':")
const TTY_SUDO = TTY_BASE.replace('@@', '[sudo] password for crimson:')
const TTY_PASSPHRASE = TTY_BASE.replace('@@', "Enter passphrase for key '/home/crimson/.ssh/id_ed25519':")
const INQUIRER = '? Which template? (Use arrow keys)\n❯ react\n  vue\n  ⠋ Loading templates...'
const LETTER_MENU = 'Choose an action:\n  a) apply\n  b) skip\n  ⠙ Waiting for input...'
const ARROW_MENU = 'Select model:\n→ 1. sonnet\n  2. opus\n  ctrl+c to cancel'
const PLAIN_MENU = 'Pick one:\n  1. Keep local\n  2. Take remote\n  ctrl+c to cancel'

describe('QA round 2 — pure classification', () => {
  it.each([
    ['tty git Username', TTY_USERNAME],
    ['tty sudo password', TTY_SUDO],
    ['tty ssh passphrase', TTY_PASSPHRASE],
    ['tty Press Enter', TTY_BASE.replace('@@', 'Press Enter to continue')],
    ['tty ssh host key (yes/no)?', TTY_BASE.replace('@@', 'Are you sure you want to continue connecting (yes/no/[fingerprint])?')],
    ['inquirer (Use arrow keys) + spinner', INQUIRER],
    ['lettered menu + "Waiting for input..."', LETTER_MENU],
    ['→ cursor menu + ctrl+c to cancel', ARROW_MENU],
    ['plain numbered block + ctrl+c to cancel', PLAIN_MENU],
    ['➜ cursor', 'Choose:\n➜ 1. first'],
    ['▶ cursor', 'Choose:\n▶ 1. first'],
    ['❱ cursor', 'Choose:\n❱ 1. first'],
    ['Press any key', 'Done. Press any key to exit'],
    ['Waiting for user confirmation', '⣾ Waiting for user confirmation'],
  ])('%s → prompt', (_n, screen) => {
    expect(classifyWaitingScreen(screen)).toBe('prompt')
  })

  it('tty repro would otherwise be active (spinner + esc to interrupt)', () => {
    expect(looksActive(TTY_USERNAME)).toBe(true)
  })

  it('numbered list in Claude output above a running spinner stays active', () => {
    const s = '● Plan:\n  1. Fix the parser\n  2. Add tests\n✢ Osmosing… (1m 2s · ↓ 1.2k tokens)\n────────────────────\n❯\n────────────────────\n  esc to interrupt'
    expect(classifyWaitingScreen(s)).toBe('active')
  })

  it('activeStuckSignature ignores the Claude spinner line and counters', () => {
    const a = TTY_BASE.replace('@@', 'x')
    const b = a.replace('✢ Pushing… (12s · ↓ 1.12k tokens)', '✽ Crafting… (2m 5s · ↑ 3.4k tokens)')
    expect(activeStuckSignature(a)).toBe(activeStuckSignature(b))
    expect(activeStuckSignature(a)).not.toBe(activeStuckSignature(a.replace('Running…', 'done')))
  })

  it('shouldAlertWaitingHardCap: once, at 5×threshold', () => {
    expect(shouldAlertWaitingHardCap(199_999, 0, false, 40_000)).toBe(false)
    expect(shouldAlertWaitingHardCap(200_000, 0, false, 40_000)).toBe(true)
    expect(shouldAlertWaitingHardCap(900_000, 0, true, 40_000)).toBe(false)
    expect(shouldAlertWaitingHardCap(900_000, null, false, 40_000)).toBe(false)
  })
})

// ── QA round 3 (qa-noise-round2-7eb78f0) reproductions ──
const SEP = '─'.repeat(40)
const idle = (body: string) => `${body}\n${SEP}\n❯\n${SEP}\n  ? for shortcuts`
const running = (body: string) => `${body}\n✢ Pondering… (12s · ↓ 1.12k tokens)\n${SEP}\n❯\n${SEP}\n  ⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt`

describe('QA round 3 M-1: assistant output / tool output is not a prompt', () => {
  it.each([
    ['idle numbered list', idle('● Next steps:\n  1. Fix the parser\n  2. Add tests\n  3. Release'), 'unknown'],
    ['idle lettered list', idle('● Options:\n  a) keep it\n  b) drop it'), 'unknown'],
    ['no-box summary list', '● Summary\n1. Updated noise.ts\n2. Added tests', 'unknown'],
    ['YAML "password:" in running tool output', running('  ⎿  db:\n       host: localhost\n       password:\n       user: app'), 'active'],
    ['prose "…DB password:" while running', running('● Next I will set the DB password:'), 'active'],
    ['answered apt [Y/n] Y in output', running('  ⎿  Do you want to continue? [Y/n] Y\n     Setting up curl ...'), 'active'],
    ['"press Enter" prose in output', running('  ⎿  To finish setup, press Enter when prompted.'), 'active'],
    ['gemini running list', '✦ Steps:\n  1. read\n  2. write\n⠏ Thinking... (esc to cancel, 12s)', 'active'],
    ['codex running list', '• Plan\n  1. read\n  2. write\n• Working (12s • esc to interrupt)', 'active'],
  ])('%s → %s', (_n, screen, want) => {
    expect(classifyWaitingScreen(screen)).toBe(want)
  })
})

describe('QA round 3 L-3: remaining unrecognised prompts', () => {
  it.each([
    ['bash select inside a tool', running('  ⎿  Select target:\n       1) staging\n       2) production\n     #?')],
    ['OTP input', running('  ⎿  Enter OTP code:')],
    ['token paste', running('  ⎿  Paste your token:')],
    ['menu with description lines', 'Pick a strategy:\n  1. Keep local\n     keeps your working copy\n  2. Take remote\n     discards local edits'],
    ['gutter menu', '│ 1. fast\n│ 2. safe'],
    ['bracket menu', '  [1] fast\n  [2] safe'],
    ['idle Claude asking a question with options', idle('Which one should I use?\n  1. sonnet\n  2. opus')],
  ])('%s → prompt', (_n, screen) => {
    expect(classifyWaitingScreen(screen)).toBe('prompt')
  })

  it('tty prompt of a FINISHED tool on an idle Claude screen is history, not a prompt', () => {
    expect(classifyWaitingScreen(idle("  ⎿  Username for 'https://github.com':"))).toBe('unknown')
  })

  it('promptCandidate skips the spinner/footer and flags tool output', () => {
    expect(promptCandidate(TTY_USERNAME)).toEqual({ line: "Username for 'https://github.com':", inToolOutput: true })
    expect(promptCandidate(running('● Next I will set the DB password:'))).toBeNull()
  })
})

// ── Round 3 replay regressions (29c7ae0: 24 active→prompt over 4439 logged screens) ──
// Lines Claude draws BELOW its spinner (tip, queued user input) are chrome, not tool output.
const FOOTER = '  ⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt'
describe('QA round 3 replay: chrome under the spinner is not a prompt', () => {
  it.each([
    ['⎿ Tip …? under spinner (\\xa0, box) — smon-2026-09-26T03-56-46-731Z.log:35245',
      `● Bash(echo "=== catalog.json structure ===")\n  ⎿  Running…\n· Mulling… (18s · ↓ 957 tokens)\n  ⎿  Tip: Did you know you can drag and drop image files into your terminal?\n${SEP}\n❯\n${SEP}\n  ⏵⏵ accept edits on · 1 shell · esc to interrupt · ↓ to manage`],
    ['⎿ Tip …? under spinner, no box (footer only)',
      `  ⎿  total 20\n     … +11 lines (ctrl+o to expand)\n* Scurrying… (18s · ↑ 993 tokens)\n  ⎿  Tip: Did you know you can drag and drop image files into your terminal?\n${FOOTER}`],
    ['queued user message ending in "?" under spinner',
      `  ⎿  Running…\n· Finagling… (2m 18s · ↓ 6.0k tokens)\n  ❯ 그 팀원들이 frontend 돌려볼려면,\n    static page 올려놓는걸론 안되지?\n${SEP}\n❯ Press up to edit queued messages\n${SEP}\n  3 shells · esc to interrupt · ↓ to manage`],
    ['multi-line Tip whose first line ends in ":"',
      `  ⎿  Waiting…\n* Whirlpooling… (8m 42s · ↓ 32.9k tokens · thinking)\n  ⎿  Tip: Working with HTML/CSS? Install the frontend-design plugin:\n     /plugin install frontend-design@claude-plugins-official\n${SEP}\n❯\n${SEP}\n${FOOTER}`],
    ['collapsed-output marker ending in ":" (garbled render) above spinner',
      `  ⎿  … +26 lines (ctrl+o to expand)stall the frontend-design plugin:\n* Whirlpooling… (8m 42s · ↓ 32.9k tokens)\n${SEP}\n❯\n${SEP}\n${FOOTER}`],
    ['manager running `until … grep -qiE "Do you want to proceed|1. Yes"` (phrase only in command text)',
      `● Bash(until ilogsession tail w -n 25 | grep -qiE "Do you want to proceed|1\\. Yes"; do sleep 6; done)\n  ⎿  Running…\n· Imagining… (56s · ↓ 1.5k tokens)\n${SEP}\n❯\n${SEP}\n  esc to interrupt`],
  ])('%s → active', (_n, screen) => {
    expect(classifyWaitingScreen(screen)).toBe('active')
  })

  it('a real tool prompt ABOVE the spinner still wins with a Tip line below it', () => {
    const s = `  ⎿  Enter OTP code:\n✢ Pondering… (12s · ↓ 1.1k tokens)\n  ⎿  Tip: Did you know you can drag and drop image files into your terminal?\n${SEP}\n❯\n${SEP}\n${FOOTER}`
    expect(promptCandidate(s)).toEqual({ line: '  ⎿  Enter OTP code:', inToolOutput: true })
    expect(classifyWaitingScreen(s)).toBe('prompt')
  })
})

describe('QA round 3 L-4: clock timers are churn', () => {
  it('mm:ss / h:mm:ss clocks do not change the stuck signature', () => {
    expect(activeStuckSignature('x\n⠋ Running… (00:12)')).toBe(activeStuckSignature('x\n⠙ Running… (00:13)'))
    expect(activeStuckSignature('x\nelapsed 1:02:03')).toBe(activeStuckSignature('x\nelapsed 1:02:04'))
  })
})

describe('(c) shouldAlertResubscribe — pure', () => {
  it('alerts once at the threshold', () => {
    expect(shouldAlertResubscribe(4, false, 5)).toBe(false)
    expect(shouldAlertResubscribe(5, false, 5)).toBe(true)
    expect(shouldAlertResubscribe(6, true, 5)).toBe(false)
  })
})

// ── Monitor integration ──

type Handler = (screen: string) => ApprovalResult
function harness(handler: Handler) {
  const calls: string[] = []
  const approvalHandler: ApprovalHandler = {
    async handlePermission(_s, screen, state) {
      calls.push(screen)
      return { consecutiveApproves: state.consecutiveApproves, ...handler(screen) }
    },
  }
  const monitor = new SessionMonitor(['w'], { notifySession: 'm', interval: 1500, approvalHandler, dryRun: true })
  const notes: Array<{ type: string; msg: string }> = []
  const notifier = (monitor as any).notifier
  // Delivery outcome per notify (default 'delivered'); reported async like the real deliverer.
  const outcomes: Array<'delivered' | 'failed' | 'stale'> = []
  vi.spyOn(notifier, 'notify').mockImplementation((...a: any[]) => {
    notes.push({ type: a[1], msg: a[2] })
    const cb = a[4]?.onOutcome
    const kind = outcomes.shift() ?? 'delivered'
    if (cb) {
      const o = kind === 'delivered' ? { status: 'delivered', attempts: 1 }
        : kind === 'failed' ? { status: 'failed', attempts: 8, exitCode: 5, error: 'gave up' }
        : { status: 'dropped', reason: 'stale' }
      void Promise.resolve().then(() => cb(o))
    }
  })
  vi.spyOn(notifier, 'log').mockImplementation(() => {})
  return { monitor, calls, notes, outcomes }
}
const waiting = (tail: string) => statusCb!({ primary: 'waiting', tailContent: tail })

describe('(a)(b) SessionMonitor noise fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    statusCb = null
    subscribeCount = 0
    vi.mocked(execSync).mockImplementation(((cmd: string) => {
      if (cmd.includes('#{pane_pid}')) return '4242'
      if (cmd.startsWith('pstree')) return 'bash(4242)---claude(4243)'
      return ''
    }) as any)
  })
  afterEach(() => vi.useRealTimers())

  it('(a) running-tool screen reported as waiting → approver NOT called, no escalation', async () => {
    const h = harness(() => ({ action: 'escalated', reason: 'unparseable-permission', severity: 'manual', notice: { message: 'Unparseable' } }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(RUNNING_BASH)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.calls).toHaveLength(0)
    expect(h.notes.filter((n) => n.type === 'escalation')).toHaveLength(0)
    h.monitor.stop()
  })

  it('(a) MISSED-APPROVAL regression: real permission prompt still reaches the approver', async () => {
    const h = harness(() => ({ action: 'approved', reason: 'tierD:safe' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(1600)
    expect(h.calls).toEqual([BASH_PROMPT])
    h.monitor.stop()
  })

  it('(a) MISSED-APPROVAL regression: prompt with active markers still reaches the approver', async () => {
    const h = harness(() => ({ action: 'approved', reason: 'tierD:safe' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(PROMPT_WITH_ACTIVE_MARKERS)
    await vi.advanceTimersByTimeAsync(1600)
    expect(h.calls).toHaveLength(1)
    h.monitor.stop()
  })

  it('(a) unknown screen → approver not called; safety net alerts once past threshold', async () => {
    const h = harness(() => ({ action: 'escalated', reason: 'x', notice: { message: 'x' } }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting('● Done.\n────\n❯\n────\n  ? for shortcuts')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(h.calls).toHaveLength(0)
    const esc = h.notes.filter((n) => n.type === 'escalation')
    expect(esc).toHaveLength(1)
    expect(esc[0].msg).toMatch(/^Waiting for \d+s: no confirmed prompt affordance/)
    h.monitor.stop()
  })

  it('QA HIGH-1: repro screens a/b/c reach the approver', async () => {
    const h = harness(() => ({ action: 'approved', reason: 'tierD:safe' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    for (const screen of [QA_REPRO_A, QA_REPRO_B, QA_REPRO_C]) {
      waiting(screen)
      await vi.advanceTimersByTimeAsync(6_000) // past APPROVAL_COOLDOWN
    }
    expect(h.calls).toEqual([QA_REPRO_A, QA_REPRO_B, QA_REPRO_C])
    h.monitor.stop()
  })

  it('QA HIGH-1 defense: an unchanged "active" waiting screen alerts ONCE after 3×threshold (+ hard cap once)', async () => {
    const h = harness(() => ({ action: 'approved', reason: 'x' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(RUNNING_BASH) // frozen screen
    await vi.advanceTimersByTimeAsync(110_000) // < 3 × 40s
    expect(h.notes.filter((n) => n.type === 'escalation')).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(15_000) // ≥ 120s
    let esc = h.notes.filter((n) => n.type === 'escalation')
    expect(esc).toHaveLength(1)
    expect(esc[0].msg).toMatch(/^Waiting for \d+s: screen looks active but has not changed/)
    await vi.advanceTimersByTimeAsync(300_000)
    esc = h.notes.filter((n) => n.type === 'escalation')
    // backstop once per screen + the screen-independent hard cap once (≥ 200s)
    expect(esc).toHaveLength(2)
    expect(esc[0].msg).toMatch(/screen looks active but has not changed/)
    expect(esc[1].msg).toMatch(/^Waiting for \d+s \(server has reported 'waiting' continuously/)
    expect(h.calls).toHaveLength(0)
    h.monitor.stop()
  })

  it('QA-2 HIGH-1: only the Claude spinner line ticks (tool blocked on /dev/tty) → backstop fires', async () => {
    const h = harness(() => ({ action: 'approved', reason: 'x' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    const verbs = ['Pushing', 'Osmosing', 'Crafting']
    for (let t = 0; t < 130; t += 3) {
      waiting(RUNNING_BASH.replace('✢ Osmosing… (11m 42s · ↓ 50.1k tokens)', `✽ ${verbs[t % 3]}… (${t}s · ↓ ${(1 + t / 100).toFixed(2)}k tokens)`))
      await vi.advanceTimersByTimeAsync(3_000)
    }
    const esc = h.notes.filter((n) => n.type === 'escalation')
    expect(esc).toHaveLength(1)
    expect(esc[0].msg).toMatch(/screen looks active but has not changed/)
    h.monitor.stop()
  })

  it('QA HIGH-1 defense: a really running agent (output changes) never trips the backstop; hard cap still fires once at 5×threshold', async () => {
    const h = harness(() => ({ action: 'approved', reason: 'x' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    const tick = async (from: number, to: number) => {
      for (let t = from; t < to; t += 3) {
        waiting(RUNNING_BASH.replace('git status --short', `git status --short # step ${t}`))
        await vi.advanceTimersByTimeAsync(3_000)
      }
    }
    await tick(0, 195)
    expect(h.notes.filter((n) => n.type === 'escalation')).toHaveLength(0)
    await tick(195, 400)
    const esc = h.notes.filter((n) => n.type === 'escalation')
    expect(esc).toHaveLength(1)
    expect(esc[0].msg).toMatch(/^Waiting for \d+s \(server has reported 'waiting' continuously/)
    // leaving 'waiting' for ≥ WAITING_EPISODE_GAP_MS ends the episode; a new long episode alerts again
    statusCb!({ primary: 'working' })
    await vi.advanceTimersByTimeAsync(20_000)
    await tick(400, 610)
    expect(h.notes.filter((n) => n.type === 'escalation')).toHaveLength(2)
    h.monitor.stop()
  })

  it.each([
    ['git Username', TTY_USERNAME],
    ['sudo password', TTY_SUDO],
    ['ssh passphrase', TTY_PASSPHRASE],
  ])('QA-2 HIGH-1: tty prompt (%s) under a running Claude tool reaches the approver', async (_n, screen) => {
    const h = harness(() => ({ action: 'escalated', reason: 'unparseable-permission', severity: 'manual', notice: { message: 'Unparseable' } }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(screen)
    await vi.advanceTimersByTimeAsync(1600)
    expect(h.calls).toEqual([screen])
    expect(h.notes.filter((n) => n.type === 'escalation').map((n) => n.msg)).toEqual(['Unparseable'])
    h.monitor.stop()
  })

  it('QA round 3 M-2: server flapping waiting<->working does not reset the backstops', async () => {
    const h = harness(() => ({ action: 'approved', reason: 'x' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    for (let t = 0; t < 260_000; t += 31_500) {
      waiting(RUNNING_BASH) // frozen 'active' screen
      await vi.advanceTimersByTimeAsync(30_000)
      statusCb!({ primary: 'working' }) // one non-waiting poll
      await vi.advanceTimersByTimeAsync(1_500)
    }
    const esc = h.notes.filter((n) => n.type === 'escalation').map((n) => n.msg)
    expect(esc.some((m) => /screen looks active but has not changed/.test(m))).toBe(true)
    expect(esc.some((m) => /server has reported 'waiting' continuously/.test(m))).toBe(true)
    expect(esc).toHaveLength(2)
    h.monitor.stop()
  })

  it('QA round 3 M-2: a chain of auto-approved prompts is not one stuck episode (no hard cap)', async () => {
    const h = harness(() => ({ action: 'approved', reason: 'tierD:safe' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    for (let t = 0; t < 400_000; t += 12_000) {
      waiting(BASH_PROMPT)
      await vi.advanceTimersByTimeAsync(3_000)
      waiting(RUNNING_BASH.replace('git status --short', `git status --short # ${t}`)) // server stays 'waiting'
      await vi.advanceTimersByTimeAsync(9_000)
    }
    expect(h.calls.length).toBeGreaterThan(20)
    expect(h.notes.filter((n) => n.type === 'escalation')).toHaveLength(0)
    h.monitor.stop()
  })

  it('(b) escalated prompt is NOT re-alerted as "Waiting for Ns" while it stays pending', async () => {
    let first = true
    const h = harness(() => {
      if (first) { first = false; return { action: 'escalated', reason: 'tierD:deny:.env', severity: 'critical', notice: { message: 'DENY .env' } } }
      return { action: 'skipped', reason: 'Already escalated (waiting for manual handling)' }
    })
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(55_000) // past the 40s threshold, within approver's 60s TTL
    const esc = h.notes.filter((n) => n.type === 'escalation')
    expect(esc.map((n) => n.msg)).toEqual(['DENY .env'])
    h.monitor.stop()
  })

  it('F2 (stale-esc 1002): escalation carries isCurrent → false once the prompt is answered', async () => {
    const h = harness(() => ({ action: 'escalated', reason: 'tierD:no-match', severity: 'manual', notice: { message: 'needs human' } }))
    const notify = vi.mocked((h.monitor as any).notifier.notify)
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(1600)
    const call = notify.mock.calls.find((c: any[]) => c[2] === 'needs human')!
    const isCurrent = (call[4] as { isCurrent?: () => boolean }).isCurrent!
    expect(isCurrent()).toBe(true)
    statusCb!({ primary: 'working' }) // prompt answered
    await vi.advanceTimersByTimeAsync(1600)
    expect(isCurrent()).toBe(false)
    h.monitor.stop()
  })

  it.each(['failed', 'stale'] as const)(
    'QA 1002 MED2: first escalation NOT delivered (%s) → alerted again (failed: the same one re-sent; stale: a fresh one); once delivered → suppressed',
    async (firstOutcome) => {
      const lastEsc = new Map<string, number>()
      const h = harness((screen) => {
        if (Date.now() - (lastEsc.get(screen) ?? -Infinity) >= 60_000) {
          lastEsc.set(screen, Date.now())
          return { action: 'escalated', reason: 'tierD:no-match', severity: 'manual', notice: { message: 'needs human' } }
        }
        return { action: 'skipped', reason: 'Already escalated (waiting for manual handling)' }
      })
      h.outcomes.push(firstOutcome) // 1st: not delivered; later: delivered (default)
      await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
      waiting(BASH_PROMPT)
      await vi.advanceTimersByTimeAsync(5_000)
      const alerts = () => h.notes.filter((n) => n.type === 'escalation')
      expect(alerts().map((n) => n.msg)).toEqual(['needs human'])
      // 1st never arrived → the prompt is NOT marked alerted: it is alerted again
      // (by the safety net past the threshold, or the approver's TTL re-escalation)
      await vi.advanceTimersByTimeAsync(62_000)
      expect(alerts()).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(130_000) // more TTL expiries, hard cap
      expect(alerts()).toHaveLength(2) // 2nd was delivered → one alert per prompt
      h.monitor.stop()
    })

  it('F1 (stale-esc 1002): approver re-escalates the SAME prompt after its 60s TTL → manager notified once', async () => {
    // Mirrors smon-approval: 'escalated', then 'Already escalated' until the
    // 60s ESCALATION_TTL expires, then 'escalated' again for the same prompt.
    const lastEsc = new Map<string, number>() // per request signature, like the Approver
    const h = harness((screen) => {
      if (Date.now() - (lastEsc.get(screen) ?? -Infinity) >= 60_000) {
        lastEsc.set(screen, Date.now())
        return { action: 'escalated', reason: 'tierD:no-match', severity: 'manual', notice: { message: 'needs human' } }
      }
      return { action: 'skipped', reason: 'Already escalated (waiting for manual handling)' }
    })
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(65_000)
    await vi.advanceTimersByTimeAsync(130_000) // two more TTL expiries
    const escalatedCalls = h.calls.length
    expect(escalatedCalls).toBeGreaterThan(3)
    expect(h.notes.filter((n) => n.msg === 'needs human')).toHaveLength(1)
    // a DIFFERENT prompt is a new escalation
    waiting(WEB_SEARCH_PROMPT)
    await vi.advanceTimersByTimeAsync(130_000)
    expect(h.notes.filter((n) => n.msg === 'needs human')).toHaveLength(2)
    // only the (independent, once-per-episode) hard cap may add to it
    const others = h.notes.filter((n) => n.type === 'escalation' && n.msg !== 'needs human')
    expect(others.every((n) => /server has reported 'waiting' continuously/.test(n.msg))).toBe(true)
    h.monitor.stop()
  })

  it('(b) after approval, a running aftermath still reported as waiting never yields "Waiting for Ns"', async () => {
    const h = harness(() => ({ action: 'approved', reason: 'tierD:safe' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(1600)
    expect(h.calls).toHaveLength(1)
    waiting(RUNNING_BASH) // server keeps 'waiting' while the approved tool runs
    await vi.advanceTimersByTimeAsync(90_000)
    expect(h.notes.filter((n) => /Waiting for/.test(n.msg))).toHaveLength(0)
    // next real prompt starts a fresh timer: handled immediately, no stale 'Waiting for'
    waiting(WEB_SEARCH_PROMPT)
    await vi.advanceTimersByTimeAsync(1600)
    expect(h.calls).toHaveLength(2)
    expect(h.notes.filter((n) => /Waiting for/.test(n.msg))).toHaveLength(0)
    h.monitor.stop()
  })

  it('(b) manager-approved escalation → running aftermath → no "Waiting for Ns"', async () => {
    let first = true
    const h = harness(() => {
      if (first) { first = false; return { action: 'escalated', reason: 'tierD:no-match', severity: 'manual', notice: { message: 'needs human' } } }
      return { action: 'skipped', reason: 'Already escalated (waiting for manual handling)' }
    })
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(20_000)
    waiting(OUTPUT_THINKING) // manager pressed 1; tool runs; server still says waiting
    await vi.advanceTimersByTimeAsync(90_000)
    const esc = h.notes.filter((n) => n.type === 'escalation').map((n) => n.msg)
    expect(esc).toEqual(['needs human'])
    h.monitor.stop()
  })
})

describe('(c) resubscribe notifications', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    statusCb = null
    subscribeCount = 0
    vi.mocked(execSync).mockImplementation(((cmd: string) => {
      if (cmd.includes('#{pane_pid}')) return '4242'
      if (cmd.startsWith('pstree')) return 'bash(4242)---claude(4243)'
      return ''
    }) as any)
  })
  afterEach(() => vi.useRealTimers())

  it('logs each resubscribe; notifies the manager once after 5 consecutive failures; resets on status', async () => {
    const h = harness(() => ({ action: 'approved', reason: 'x' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    const warns = () => h.notes.filter((n) => n.type === 'warning')

    await vi.advanceTimersByTimeAsync(4 * 31_500) // 4 resubscribes
    expect(subscribeCount).toBeGreaterThanOrEqual(1 + 4)
    expect(warns()).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(2 * 31_500) // 5th (+6th)
    expect(warns()).toHaveLength(1)
    expect(warns()[0].msg).toMatch(/after 5 consecutive resubscribes/)

    await vi.advanceTimersByTimeAsync(10 * 31_500)
    expect(warns()).toHaveLength(1) // still once

    // status arrives → streak resets; a later outage needs 5 more failures
    statusCb!({ primary: 'idle' })
    await vi.advanceTimersByTimeAsync(1500)
    ;(h.monitor as any).sessions.get('w').serverStatus = null
    await vi.advanceTimersByTimeAsync(4 * 31_500)
    expect(warns()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(2 * 31_500)
    expect(warns()).toHaveLength(2)
    h.monitor.stop()
  })
})
