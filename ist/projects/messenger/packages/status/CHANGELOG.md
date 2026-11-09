# Changelog

## 0.5.4 (2026-11-07)

- The hint for a send blocked by an open dialog now says: read the dialog with `imessenger pending <session> --full`;
  if it is yours to decide, answer it (`key` / `send --no-enter`) and send again; if not, report it to your manager
  (owner decision 2026-11-07). `--expect` is gone from the hint. It carries the session's IST name when the caller passes
  `aliases`, else the given name. The start-up dialog hint is unchanged, and so is how a hint reaches the sender.
  **`send --no-enter` needs @ist/messenger-cli 0.9.0.** Publish this first, then cli 0.9.0, which depends on `^0.5.4`,
  right after it.
- `parseDialog` no longer removes an ASCII `|` at the start or end of a line. `| grep err` read as `grep err`, so the
  command in `imessenger pending` differed from the one that would run. This covers `title`, `command`, `note`,
  `question` and `footer`. Box borders (`│`, `┃`) are still removed. No captured CLI draws a border with `|`.
- `dialogFingerprint` values do not change: `fingerprint.ts` keeps its own `clean`. **Known limit:** commands that differ
  only by a `|` at a line's edge have one value, so a re-check cannot tell them apart. Pinned by a constructed test.
- Tests: real capture in `__fixtures__/linux-2.1.319`.

## 0.5.3 (2026-11-06)

Dialogs with a queue counter (`Read file … 1 of 3`). `detectDialog` already recognised them, so `screen.ts` is
unchanged. The `key-refused:no-dialog` refusals came from the fingerprint re-check. `dialogFingerprint` and `parseDialog`
now locate the dialog by its structure.

- `dialogFingerprint` leaves out the queue counter on the heading line. The counter appears after the dialog does
  (46ms and 425ms in two runs), so the same dialog got two values and the re-check saw a different dialog. Only a
  padded counter on the line right under the top rule is left out.
- `dialogFingerprint` takes as options only the numbered run around the focused option: `1.` to the last consecutive
  number, in one column. A user prompt starting with `1. ` used to replace the dialog's heading and command, so three
  different Read dialogs got one value. A numbered line in a command used to hide what was below it (Codex).
- A rule between options (AskUserQuestion `4. Chat about this`) does not split them, so the value stays when the focus
  crosses it. `parseDialog` returns all the options and the `question` instead of option 4 alone. An option's `text`
  includes its description (`Alpha Choose Alpha`): it is drawn like a wrapped line.
- The dashed frame is taken as a whole. A rule inside it no longer cuts the command, in the value or in `parseDialog`'s
  `command` and `title`, and a command over 20 lines is hashed in full. When the frame's top is above the pane, every
  visible line counts.
- `parseDialog`: `title` and the file heading check no longer include the counter (`Read file`, not
  `Read file <padding> 1 of 3`). On Copilot's box the `note` no longer holds the transcript and the `question` is found;
  the box's first line (`Remove c.txt`) is no longer in `note`.
- One previously locked value changed: `dialog-win-dev-e2e` `07bffcb71ef3` → `f9a25f7a0d37`. Its frame top is above the
  pane and only the last 20 lines were hashed. The others, and the Codex and Copilot screens, are unchanged.
- **The value does not tell these apart:** parallel calls with the same command draw the same screen, so `Read file 1 of 2`
  and `2 of 2` on one file have one value, and so do two identical Bash calls (no counter there). Also: command lines
  above the pane, lines above the last 20 in a dialog with no rule and no frame (Codex), and an option's wrapped lines or
  description. See `fingerprint.ts`.
- **One dialog can get two values (keys refused, fail closed):** a menu whose numbers skip (`1, 2, 4`) or are right-aligned
  past 9 is not one run, so the value changes with the focus. `parseDialog` still lists all the options of a `1, 2, 4` menu.
  No real screen has either: agy shows `1-2`, `1-3` or `1-4` in all 26 corpus samples, and the `1, 2, 4` in the agy
  adapter's tests is hand-written. Pinned by tests with constructed input; to be fixed if a real screen appears.
- **@ist/messenger-cli keeps its own `dialogFingerprint` copy (`dialogRecheck.ts`), so its re-check is not fixed by this
  release.** It must use this export. Until then `imessenger pending` can show a value that differs from the cli's
  internal one on these screens; nothing compares the two.
- Tests: real captures in `__fixtures__/linux-2.1.318` and `__fixtures__/other-cli`, plus look-alike text in the input
  box and transcript. Tests with built or edited input say `constructed` in their name. The tests remove their temp
  directories (`status-inputbox-*`, `ist-msg-status-dim-*`, `ist-msg-status-test-home-*`).

## 0.5.2 (2026-11-04)

- `PERMISSION_HINT` (the hint a blocked send gets while a permission/selection prompt is open) no longer mentions
  the designated approver or `--expect-command`. It now says: read the prompt on its screen, then answer it with
  `imessenger key <session> Up/Down … Enter --expect "<option text>"`. Owner decision 2026-11-04 (istate
  `owner-decision-20261104-remove-key-gate`): the messenger-cli escalation gate (approvers) is removed and `key` takes
  key names only. Removing this security boundary is the owner's decision; it is to be redesigned later.

## 0.5.1 (2026-11-04)

- `parseDialog` kind by the dialog heading (win-dev Surface e2e, defect A): a
  file write / edit permission — heading `Create file`, `Edit file`,
  `Overwrite file`, `Write file`, `Update file`, `Edit notebook` (the whole
  first line right under the dialog's top rule) — is `kind: 'edit'`, not
  `'command'`. Its dashed frame holds file content; that text is still returned
  in `command` (and `title` is unchanged, e.g. `Create file / note.txt`).
  Any other framed dialog stays `'command'`, and so does one whose top rule is
  off screen (heading unknown: fail closed). 0.5.0 reported `create-file` as
  `command` on Linux and Windows alike.
- Tests: Linux claude 2.1.318 fixtures (`__fixtures__/linux-2.1.318`: Create /
  Edit / Overwrite file, isolated tmux server) + the Windows `dialog-write.txt`
  → `edit`; Bash dialogs (Linux + Windows) stay `command`.

## 0.5.0 (2026-11-04)

Stable. Windows (ConPTY) screens and the 11/04 busy rule (win-integration M6,
M7, M10).

- Dependency: `@ist/terminal-backend` `0.4.0-beta.4` (exact) → `^0.5.1`.
- M6: Windows claude draws the prompt and the option cursor as `>` (idle box
  `>` + NBSP), not `❯`. `>` is accepted only in structural positions:
  - option cursor `selectedOption` `^\s*[❯›>]\s*\d+[.)]\s+\S`
    (`numberedOption` also takes `2)`),
  - input box `promptLine` `^\s*[❯>](\s|$)`, tested only on the line directly
    below a `─` rule,
  - menu focus (`menu.ts`) `>` followed by a space, used only inside a detected
    dialog region (folder trust `> No, exit` → `startup-dialog`),
  - `dialog.ts` numbered option lines.
  A bare `^>` line (transcript echo of a user prompt) is not accepted anywhere.
- New `detectBusy(paneText)` → `{ busy, reason: 'spinner' | 'esc-to-interrupt' }`:
  a spinner line (`^\s*[·✢✳✶✻✽∴*]\s+\S.*…`) among the 6 non-empty lines above
  the input box, OR `esc to interrupt` in the footer below the box. Not
  "spinner is the last line above the box" (false for a whole long turn on
  Windows: tips / queued messages are drawn under the spinner).
- M10: new `backend.ts` — one read-only backend for liveness and capture.
  ConPTY: `autoStartDaemon: false` (a read never boots a supervisor);
  "ConPTY daemon not reachable" → `checkSessionLiveness` = `missing` (no
  sessions). `isDaemonUnreachable(err)` exported. After that error the cached
  backend is dropped (ConPtyBackend keeps its failed connection for the life of
  the instance), so a supervisor started later is seen (as send-retry). One production pipe
  (`IST_SUPERVISOR_PIPE` or the default); no per-session pipe lookup.
- `capturePaneRaw` on win32 uses the backend's ANSI capture (supervisor ≥0.5:
  `capture-pane -e` shape — literal spaces, one line per row, so no
  correction here). Linux keeps the direct `tmux capture-pane -e` call
  unchanged.
- Session names: tmux keeps prefix `''` (Linux argv unchanged; callers pass
  `ist--m1`). ConPTY uses the backend default prefix `ist--`: `m1` →
  `ist--m1`, `ist--m1` stays — either form works (as send-retry).
- Tests: `screen.win.test.ts` with Windows claude 2.1.317 fixtures
  (`__fixtures__/win-2.1.317`, from win-messenger-poc); `backend.test.ts`
  (options, name mapping, drop-and-reconnect for liveness and win32 capture).

## 0.5.0-beta.5 (2026-10-31)

Text typed into the input box is no longer read as a dialog. The permission
hint now hands the prompt to its manager or approver.

- `detectDialog` (B2): the input box runs from its opening rule to its
  closing rule. Lines in between (wrapped or multi-line typed text) are no
  longer dialog candidates. Only the lines after the closing rule (the
  footer) are checked. Before, a box holding text such as "Esc to cancel",
  "Do you want to proceed?" or "❯ 1. Yes / 2. No" on its second line or later
  was reported as a dialog (esc-footer / proceed-question / option-list), so
  sends were refused with exit 5. If the closing rule is not in the 20-line
  tail, the lines after the prompt line are checked as before.
- Not changed: an input box taller than the tail (opening rule out of view)
  gives `inputBox: false`, so a server `waiting` stays fail-closed. Now
  pinned by a test.
- `PERMISSION_HINT`: "Session is waiting on a prompt; nothing was sent. Hand
  it to its manager or the designated approver. If you are the approver:
  imessenger key <session> <key...> --expect-command "<command>"". No
  approver name in code (the approver list is the istate key
  `approval-approvers`).
- Tests: `screen.inputbox.test.ts` (repro cases A–I from the 10-31 exit 5
  investigation, plus H pinned). Hint tests expect `imessenger key` and
  `--expect-command`, and no `imessenger approve` or "press the option".

## 0.5.0-beta.4 (2026-10-31)

One tmux call site in `screen.ts` (was two).

- `capturePaneText(tmuxSession, timeoutMs = 2000)` is now
  `capturePaneRaw(tmuxSession, timeoutMs).then(stripDim)`. Same argv
  (`capture-pane -p -e -t =<s>:`), same timeout, same output. Signature,
  default timeout and export unchanged.
- Tests: `screen.capture.test.ts` (execFile mocked, no tmux server) checks
  argv/timeout and that the result equals `stripDim(capturePaneRaw(...))`.

## 0.5.0-beta.3 (2026-10-31)

Permission hint now points to `imessenger key` instead of `imessenger approve`.

- `PERMISSION_HINT` (now exported from `detector.ts`, reused by `waiting.ts`):
  "Answer the pending prompt first: read it, then press the option's key with
  'imessenger key <session> <key...>' (e.g. 'imessenger key <session> 2');
  nothing was sent". Used by `isSessionWaiting` (screen path and server
  confirmation) and by the detector's `getHintForWaitingDetail('permission')`.
  `STARTUP_DIALOG_HINT` is unchanged.
- The hint is only shown when a send was refused (`waiting: true`), so
  "nothing was sent" holds.
- Tests: `waiting.test.ts` and `detector.test.ts` expect the key wording and
  check that `imessenger approve` is gone.

## 0.5.0-beta.2 (2026-10-31)

Screen check judged twice: dim dropped and dim kept (fail closed).

- `detectDialogScreen(raw, { session })` (new, exported): runs `detectDialog`
  on `stripDim(raw)` and on `stripAnsi(raw)` (new: escapes removed, dim text
  kept). Either says dialog → dialog. Reason: from the side that found the
  dialog; both → the `stripDim` side. When both agree (same dialog + reason)
  the result is exactly the `stripDim` verdict, byte for byte.
- `isSessionWaiting` (screen path and server-`waiting` confirmation) now
  captures with `capturePaneRaw` (new: `capture-pane -e`, ANSI kept) and uses
  `detectDialogScreen`. An injected `capture` may return raw or plain text.
  `capturePaneText` / `stripDim` / `detectDialog` are unchanged.
- Disagreement log: one line per disagreement in
  `~/.ist/logs/messenger-status/YYYY-MM-DD.jsonl` (UTC):
  `{v:1, ts, session, stripped:{dialog,reason}, kept:{dialog,reason}, ver}` —
  no screen contents. `IST_MESSENGER_EVENTLOG=0` turns it off; write failures
  are ignored. No retention/cleanup.
- Optional `dimDisagree?: true` on `DialogDetection` (from
  `detectDialogScreen`) and `WaitingState`; absent when the verdicts agree.
- Behaviour change (intended): the 0.5.0-beta.1 negative cases (dim footer;
  dim footer + question; dim footer + question + options) are now detected as
  a dialog and each logs one line. Ghost-text idle screens (real 2026-10-30
  captures) stay `dialog:false` on both sides.
- Tests: `vitest.setup.ts` turns logging off and points HOME at a temp dir;
  `screen.dim.test.ts` re-enables logging per test with its own temp HOME.

## 0.5.0-beta.1 (2026-10-31)

Tests only — no runtime change.

- `src/screen.ansi.test.ts` + `src/__fixtures__/ansi-2.1.156/`: 4 real Claude Code
  permission dialogs captured with `capture-pane -e` (ANSI kept; source:
  ist-detector `experimental/claude-vision-detector` fixtures, see `SOURCE.md`).
  Each runs raw → `stripDim` → `detectDialog` / `isSessionWaiting` (screen and
  server-'waiting' paths) and must be an open dialog with reason `esc-footer`.
- Pins exactly which SGR 2 (dim) spans `stripDim` drops per capture (only a diff
  gutter's line numbers), and guards that no dialog-identifying text
  (footer / question / options / y-n) is dim.
- Negative cases: dimming the footer, then the question, then the options of a
  real capture degrades the result to `proceed-question`, `option-list`, then
  no dialog — documenting the residual risk of `stripDim` (unchanged).

## 0.5.0-beta.0

- `'startup-dialog'` reason (structural) + `parseDialog` / `dialogFingerprint`.

## 0.4.1-beta.1

- A dead session is reported as `ended`, not a stale server `waiting`; folder-trust fixture.

## 0.4.1-beta.0

- `capture-pane -e` + `stripDim` (drop dim ghost text); server `waiting` confirmed against the screen.
