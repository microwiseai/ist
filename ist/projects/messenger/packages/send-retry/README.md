# @ist/send-retry

Tmux message send with retry and delivery verification.

## Installation

```bash
npm install @ist/send-retry
```

## Usage

```typescript
import {
  sendWithRetry,
  verifyDelivery,
  waitForIdle,
  waitForPattern
} from '@ist/send-retry'

// Send message with automatic retry
const result = await sendWithRetry('session-name', 'Hello world', {
  maxRetries: 3,
  verifyDelay: 500
})

if (result.success) {
  console.log(`Message sent in ${result.attempts} attempt(s)`)
}

// Wait for session to become idle
const idleResult = await waitForIdle('session-name', {
  timeout: 30000,
  stableChecks: 2
})

// Wait for specific pattern
const patternResult = await waitForPattern('session-name', /\[COMPLETE\]/, {
  timeout: 60000
})
```

## API

### sendWithRetry(sessionName, text, options?)

Send a message and determine whether it was really submitted — **without waiting** (fail-fast,
owner decision 2026-10-20). If the message can't be delivered now, the call returns at once with
a reason; whether and when to retry is the caller's decision.

For Claude Code / codex (input box parseable) delivery is decided by **reading the input box**:
1. **One look.** A dialog is open → `lost` / `dialog-open`. No input box (booting, redrawing) →
   `not-ready` / `not-ready`. Nothing is pasted in either case.
   **Young-session exception** (owner decision 2026-10-30, E2 — the one narrow exception to the
   2026-10-20 "never wait" rule): if the tmux session is younger than 10s (`YOUNG_SESSION_MS`;
   Claude draws the box before it accepts input) and the screen is, or may become, an agent CLI's,
   the call **waits** — at most 15s from its start (`YOUNG_READY_WAIT_MS`, option
   `youngReadyWaitMs`) — until the input box is drawn and unchanged for 1s
   (`YOUNG_READY_STABLE_MS`) or the session turns 10s old with a box; then the normal flow below
   runs. Not ready by the cap → `not-ready` / `not-ready`. A dialog during the wait is still
   `lost` / `dialog-open` at once; busy / no-echo / stuck stay fail-fast. Unknown
   session age, an old session, or a young plain shell → no wait (as before). This restores
   0.4.0's behaviour for "first send right after `isesh start`", which 0.5.0-beta.0/1 refused at
   once (exit 3).
   The box already holds exactly our text (an earlier send left it stuck) → Enter once via
   `submitIfBox`, no second paste (`reusedBox: true`); if the box stops being exactly ours in
   the ~100ms before that Enter → `not-ready` / `not-ready`, nothing sent.
   **Other text in the box is no refusal** (owner decision 2026-11-04, 0.5.2): a human draft,
   leftovers, our text plus more (`boxState` `other` | `extra`) → we paste onto it and one Enter
   submits both together — the receiving AI reads the mix. **`box-occupied` is no longer
   returned** (0.5.0–0.5.1 refused with `not-ready` / `box-occupied`); the reason stays in the
   type for compatibility only.
2. Bracketed paste (`paste-buffer -p`).
3. Echo check, at most 1.5s (`ECHO_MS`): the text (or a `[Pasted text` fold) must show in the box.
   Box was occupied → compared with the pre-paste box (`boxEchoed`): it must have changed and show
   more of our text (or more paste folds) than before, so the old content can't pass the check.
   Not seen → `lost` / `no-echo`. No Enter, no re-paste.
4. Enter **once**, then observe for at most 3s (`OBSERVE_MS`): `submitted` (text left the box) /
   `queued` (busy target moved it to its queue) / `stuck` (still in the box; `reason: 'busy'`
   when the target was busy and had not queued it yet) / `unknown` (no box readable at the end:
   `reason: 'dialog-after-enter'` or `'unobservable'`). A stuck message is the caller's to
   handle: send the same text again (step 1 hands it to `submitIfBox`) or call `submitIfBox`.

Dim text (Claude's prompt suggestions) is ignored. Other CLIs fall back to the legacy pane-diff
check, reported as `method: 'legacy'`. That check is **not** proof of delivery.

**Worst-case duration** (observed path): ≈ 0.2s (not-ready, dialog-open) · ≈ 1.7s (no-echo) ·
≈ 5s (stuck / busy: 1.5s echo + 0.15s + 3s observation + capture overhead). A young session adds
its readiness wait first: ≤ 15s (`youngReadyWaitMs`) → not-ready ≈ 15s, or a send ≈ wait + 5s. Each capture is a
`tmux` process spawn, so a heavily loaded host adds up to ~1s. Tests assert these bounds (+1s
load slack) against a fake TUI in real tmux.

**Result** (soft-fail: `success` only means the tmux commands worked):
- `delivered`: `true` (submitted, queued) / `false` (stuck, lost, not-ready) / `null` (unknown: legacy or skipVerify)
- `outcome`: `'submitted' | 'queued' | 'stuck' | 'lost' | 'not-ready' | 'unknown'`
  - `queued`: the target was busy, so Claude Code moved our text out of the box into its queue (`ctrl+x ctrl+s to send now`). It runs after the current turn. Delivered.
- `reason`: `'dialog-open'` (lost) · `'no-echo'` (lost) · `'not-ready'` (not-ready) · `'box-occupied'` (**never returned since 0.5.2**, kept in the type) · `'busy'` (stuck while the target was busy) · `'dialog-after-enter'` / `'unobservable'` (observed unknown) · `'tmux-timeout'` (`success: false`: has-session timed out — the session may exist; a missing session has no reason) · absent otherwise
- `boxState` (observed): the box relative to our text at the one look (`other` / `extra`: our message was pasted onto that content and submitted with it); `reusedBox`: not pasted, the stuck text was Entered; `dialog`: a dialog was seen after the Enter
- `busy`: the target was in the middle of a turn (spinner above the box, or `esc to interrupt`) while we watched
- `method`: `'observed' | 'legacy' | 'none'`
- `enterRetries`: extra Enters (0 unless `maxEnterRetries` > 0)
- `verified`: `observed` → `outcome === 'submitted'`; `legacy` → the pane-diff result (do not trust it)
- `readyWaitMs`: young-session readiness wait in ms (`null` = no wait)
- also: `cli`, `echoSeen`, `echoWaitMs`, `sessionAgeMs`, `submittedAtMs`, `totalMs`

**Options:**
- `cli` (0.5.1): `'claude' | 'codex' | 'other'` — the target CLI kind if the caller knows it (session metadata, e.g. the sesh config `cli` field). Given → screen / `pane_current_command` detection is skipped (also during the young-session wait); absent or any other value → detected as before. Also on `sendEnterWithVerify` and `submitIfBox`; `waitForResponse` already takes `cli`.
- `maxEnterRetries` (default: 0): extra Enters within the 3s window while the text is still in the box and the target has not been seen busy
- `youngSessionMs` (default: 10000): a session younger than this is "young" (0 disables the age check)
- `youngReadyWaitMs` (default: 15000): young sessions only — max readiness wait from the call's start; 0 = no wait, a young session is `not-ready` at once (0.5.0-beta.0/1 behaviour)
- `youngReadyStableMs` (default: 1000): during that wait the box must be unchanged this long
- `bracketed` (default: true): bracketed paste
- `pollInterval` (default: 100), `tag`
- `skipVerify` (default: false): skip the post-Enter observation
- Legacy path only: `maxRetries` (3), `postPasteDelay` (300), `verifyDelay` (1500), `checkLength` (30), `retryDelay` (500)
- `waitResponseMs` (default: 0 = no wait): opt-in response-end wait after an observed `submitted` / `queued`; the result gets `response` (see `waitForResponse`). `responsePollInterval` (default 400).
- **Removed in 0.5.0**: `waitReady`, `readyTimeout`, `readyStableMs`, `readyBootWindowMs`, `bootWindowMs`, `echoTimeout` (and results `ready`, `readyWaitMs`, `repasteCount`)

### waitForResponse(sessionName, options) — opt-in

Bounded wait for the target's turn to end (capability matrix M7). Ends when
- **A** busy was seen and then the box was idle (readable, not busy, no dialog) on 2 polls in a row
  (the idle right after the Enter, before claude starts, never counts), or
- **B** the number of end-of-turn lines (`✻ Sautéed for 1s · done`) is above the count in a capture
  taken **before** the send (`baselineTurnDone`; use `turnDoneCount(pane)`), and the target is not busy.

Never decided from the message text (a long paste shows as `[Pasted text #N +k lines]`). A dialog ends
it as `dialog`; the cap as `timeout`. `queued: true` (message queued behind a running turn) needs two
new end-of-turn lines, and A only once the queued block is gone.
Result: `{ end: 'done' | 'dialog' | 'timeout', by: 'idle-after-busy' | 'turn-done' | null, busySeen, waitedMs, afterContent }`.

### Screen rules (observer)

- Claude's prompt: `❯` (Linux) or `>` + NBSP (Windows) — `>` counts only on the box's first line
  (right under the `─` rule), never elsewhere (the transcript shows user lines as `> …`).
- Dialog: `Do you want to proceed` / `Esc to cancel`, or the focus pointer before a numbered option
  `^\s*[❯›>]\s*\d+[.)]\s` — except on the box's own prompt line (a message `1. fix it` is not a menu).
- Busy: a spinner line among the last 4 non-blank lines above the box, OR `esc to interrupt` in the footer.

### submitIfBox(sessionName, text, options?)

Press Enter **once**, and only if the input box holds **exactly** our message. This is for a message that was pasted earlier and is still sitting in the box. The call makes one decision; it does not wait for the target or retry. The full text is needed because the box shows wrapped text or a paste placeholder. Nothing is stored.

Decision order. Every step except the last returns without pressing Enter:
1. A dialog is on screen → `outcome: 'dialog'`.
2. There is no readable input box (the CLI is not claude/codex, or the box can't be parsed and no dialog is visible) → `'unobservable'`.
3. Compare the box with our message after normalising line breaks and spaces:
   - `boxState: 'empty'` (dim placeholders and suggestions don't count), `'other'`, or `'extra'` (our text plus something more) → `'mismatch'`.
   - A paste placeholder `[Pasted text #n +N lines]` counts only when it is the box's sole content and N fits our message.
   - The box is empty but our message is in the queue → `'queued'`.
4. Two more captures about 50ms apart must pass steps 1–3 again.
5. Enter, then observe with no re-Enter:
   - `'submitted'` (`stage: 'verified'`)
   - `'queued'` (`stage: 'sent'`): the target was busy
   - `'stuck'` (`stage: 'typed'`): the text was still in the box at the end of the 3s observation (`reason: 'busy'` if the target was busy, else `'stuck'`). There is no extension while busy.
   - `'unknown'` (no `stage`): no input box was readable at the end — `reason: 'dialog-after-enter'` (a dialog took over; a dialog drawn between the rules counts as no box) or `'unobservable'` (redraw). Not reported as `stuck`.

Options: `cli` (0.5.1, as in `sendWithRetry` — given → no detection), `preEnterChecks` (2), `preEnterIntervalMs` (50), `pollInterval` (100).

Worst case ≈ 3.5s. Result: `{ outcome, boxState?, enterPressed, stage?, cli, method: 'observed', dialog, busy, reason?, waitMs, submittedAtMs? }`, where `reason` is `no-session | tmux-timeout | dialog-open | box-mismatch | unobservable | stuck | busy | dialog-after-enter`.

This is not atomic. A dialog or a keystroke in the few tens of ms between the last capture and the Enter can't be prevented; the two extra captures keep that window small.

### sendEnterWithVerify(sessionName, msgPrefix, options?)

Send Enter only (for example `key Enter --force`), then report the same `delivered`/`outcome`/`method` after at most 3s of observation.
The check is observed when the box currently holds `msgPrefix`; otherwise the legacy check is used.
`maxEnterRetries` defaults to 0 here.

### verifyDelivery(sessionName, msgPrefix, options?)

Verify message delivery by checking pane content for `> {msgPrefix}` pattern.

### waitForIdle(sessionName, options?)

Wait for session to become idle (no content changes).

**Options:**
- `pollInterval` (default: 500) - Polling interval in ms
- `timeout` (default: 30000) - Maximum wait time in ms
- `stableChecks` (default: 2) - Number of stable checks required

### waitForPattern(sessionName, pattern, options?)

Wait for a specific pattern (string or RegExp) to appear.

### waitForPrompt(sessionName, promptPattern?, options?)

Wait for prompt indicator to appear (default: `>`).

## Low-level exports

- `hasSession(sessionName)` - Check if session exists
- `capturePane(sessionName, lines?)` - Capture pane content
- `pasteText(sessionName, text)` - Paste text without Enter
- `sendEnter(sessionName)` - Send Enter key
- `sendEscape(sessionName)` - Send Escape key
- `sleep(ms)` - Sleep helper
- `checkSession(sessionName)` - `'exists' | 'missing' | 'timeout'`
- `TMUX_CALL_TIMEOUT_MS` - time limit for ONE tmux call: 5000 ms (= terminal-backend interface v1's default input timeout; 2000 ms through 0.5.0-beta.2). A hung call ends with `TerminalTimeoutError`; a has-session timeout is reported as `checkSession` → `'timeout'` / `reason: 'tmux-timeout'`, not as a missing session. There is no unlimited setting.

All terminal access goes through `@ist/terminal-backend` `pickBackend`: tmux everywhere except
Windows (ConPty). On ConPTY: a session name `m1` targets the supervisor session `ist--m1`
(`ist--m1` also works); send-retry never starts a supervisor — no daemon on the pipe means
"no session" (`hasSession` → false, capture/send → `TerminalSessionNotFoundError`); multi-line text
is always pasted bracketed. When a tmux call fails, the rejected error's **first line** holds tmux's stderr:
`tmux paste-buffer failed: <stderr> (<original first line>)`. The error class, `.stderr` (full
text) and `.code` are unchanged; errors without stderr (timeout, ENOENT) are unchanged too.

## License

SSPL-1.0
