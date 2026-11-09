# Changelog

## 0.5.2 (2026-11-04) — stable

### Changed (owner decision 2026-11-04)
- **An input box holding other text is no longer refused.** `boxState` `other` / `extra` (a human
  draft, leftovers, our text plus more) → our message is pasted onto it and one Enter submits both
  — the receiving AI reads the mix. 0.5.0–0.5.1 (H1) returned `not-ready` / `box-occupied` and
  pasted nothing. **`'box-occupied'` is no longer returned**; it stays in `DeliveryReason`
  (marked `@deprecated`) for compatibility. `boxState` now reports the pre-paste state on the
  pasted path too (was always `'empty'` there).
- Unchanged: box exactly ours → Enter once via `submitIfBox`, no second paste (`reusedBox`);
  dialog-open, not-ready (no box / young), busy, no-echo, stuck.
- `reusedBox` race (box stopped being ours before `submitIfBox`'s Enter): `not-ready` / `not-ready`
  (was `box-occupied`). Nothing sent, as before.

### Added
- `boxEchoed(beforeBoxText, boxText, probes)` (observer): the echo check for an occupied box — the
  box must have changed and show more of our probes or more `[Pasted text` folds than before the
  paste, so a draft that already holds our words or a fold can't pass the check. An empty box keeps
  the exact old check (`boxHasMessage`). Post-Enter observation is unchanged: our text still in the
  box → stuck; gone → submitted/queued (tested with a draft + a target that ignores Enter).

tmux argv unchanged (golden tests unchanged).

## 0.5.1 (2026-11-04) — stable

### Added
- **`opts.cli?: 'claude' | 'codex' | 'other'`** on `sendWithRetry`, `sendEnterWithVerify` and
  `submitIfBox` (capability matrix fix queue: "CLI kind from session metadata" — callers read the
  sesh config `cli` field). Given → `detectCli` (screen banner / `pane_current_command`) is not
  called, including during the young-session readiness wait; absent or an unknown value → detected
  exactly as before. `waitForResponse` already took `cli` (no detection there).
- `resolveCli(given, pane, paneCommand?)` export (`src/cli.ts`).

Linux behaviour without `cli` is unchanged; tmux argv unchanged (golden tests unchanged).

## 0.5.0 (2026-11-04) — stable

Stable release of the 0.5.0 line (everything in the 0.5.0-beta.* entries below), plus the Windows
fixes found by the win-dev M-axis PoC on a Surface with real claude 2.1.317 (capability matrix
M6–M10, `experimental/win-dev/packages/win-messenger-poc`). Linux tmux behaviour and argv are
unchanged (golden tests unchanged).

### Changed
- **`@ist/terminal-backend` `^0.5.1`** (was pinned `0.4.0-beta.8`) — closes known issue M3
  (prerelease dependency). The 0.4 root API send-retry uses is unchanged in 0.5.x; the supervisor
  0.5 ansi capture equals `capture-pane -e` (real spaces, one line per row), so the PoC's
  cursor-forward / re-wrap corrections are not needed.
- **ConPTY options** `{ prefix: 'ist--', autoStartDaemon: false }` (were `{ prefix: '' }`), new
  internal export `_CONPTY_OPTIONS`:
  - name mapping (M1): user name `m1` → supervisor session `ist--m1`; `ist--m1` is kept (backend
    `resolveName`). With `prefix: ''` a messenger name never matched on Windows.
  - M10 (owner decision 2026-11-04 (가), one production pipe): send-retry never boots a
    supervisor. "ConPTY daemon not reachable" = no session: `hasSession` → `false`
    (`checkSession` → `'missing'`), capture / paste / keys reject with
    `TerminalSessionNotFoundError` (`message` `[ConPTY supervisor] session not found: <name>`,
    the daemon error on `.stderr`), `paneInfo` → nulls. The failed backend is dropped (the
    backend caches a failed connect), so a daemon started later is seen. No per-session pipe record.
- **Busy rule (M7)**: a spinner line among the last 4 non-blank lines above the box
  (`SPINNER_SCAN_LINES`) OR `esc to interrupt` in the footer. Before: the spinner had to be the
  LAST line — false for a whole 12 s turn on Windows (tips / tool lines are drawn under it).
- **Dialog rule (M6)**: the focus pointer before ANY numbered option, `^\s*[❯›>]\s*\d+[.)]\s`
  (`OPTION_POINTER`; was `1.` only — the pointer moves, e.g. `> 4. No`). Inside a parsed box its
  first line (the prompt line) is skipped: a message `1. fix it` in the box is no longer read as
  a dialog (before: `lost` / `dialog-open`).

### Added
- **Windows claude prompt `>` (+NBSP) (M6)**: accepted on the box's first line only (right under
  the `─` rule) — `detectCli` (claude without `pane_current_command`, which ConPTY lacks),
  `boxContent` / `matchBox` (an empty `>` box is `empty`, not `other` → before, every Windows send
  was `box-occupied` or the legacy path). A `>` elsewhere (transcript user lines) does not count.
- **ConPTY: multi-line text is always bracketed (M9)**: `pasteText` (used by `sendText` and by
  `bracketed: false`) sends multi-line text with `{ bracketed: true }` on ConPTY — unbracketed,
  each CR submits its line or not depending on timing. tmux unchanged.
- **Opt-in response-end wait (M7)**: `waitForResponse(session, { baselineTurnDone, timeoutMs, … })`
  and `sendWithRetry({ waitResponseMs })` → `SendResult.response`. Done = busy seen then idle on 2
  polls in a row, or more end-of-turn lines (`✻ … for Ns · done`) than in the PRE-send capture.
  Never anchored on the message text (a folded `[Pasted text …]` paste ended a text-anchored wait
  at 0.18 s); the ≈0.17 s idle right after the Enter never counts. Dialog → `dialog`; cap →
  `timeout`; queued messages need the running turn to end first. Default off: fail-fast unchanged.
- Exports: `waitForResponse`, `RESPONSE_POLL_MS`, `RESPONSE_STABLE_IDLE_POLLS`, `turnDoneCount`,
  `queueShown`, `dialogOpen` (moved to observer, still exported from send-retry), `OPTION_POINTER`,
  `SPINNER_SCAN_LINES`; types `ResponseWaitOptions`, `ResponseResult`, `ResponseEnd`.
- Tests: real Windows claude screens as fixtures (`tests/fixtures/win-claude/`), the real
  ConPtyBackend driven on Linux against a pipe with no daemon (`tests/conpty.test.ts`), response
  wait on the fake TUI in real tmux (private server).

### Known issues (carried, unchanged)
- N3 (a similar-sized human paste can read as ours), N6 (a failure after the paste throws), N2
  residual (the 5 s limit is per call, not per send) — see 0.5.0-beta.0. The ConPTY backend has no
  per-call timeout on `hasSession`, so `checkSession` → `'timeout'` is tmux-only.
- `detectCli` on ConPTY reads the screen only (no foreground command); passing the CLI type from
  session metadata is a messenger-cli change (fix queue, not in this package).
- `SubmitOutcome` / `DeliveryOutcome` `unknown` (since beta.0) must be mapped by exhaustive
  consumers (messenger-cli `SUBMIT_EXIT`).

## 0.5.0-beta.3 (2026-10-31) — prerelease (dist-tag `beta`)

### Changed
- **`TMUX_CALL_TIMEOUT_MS` 2000 → 5000 ms**, to match terminal-backend interface v1's default
  input timeout (owner decision 2026-10-30, §7-3). 2 s was tight on a loaded host. Still no
  unlimited setting. A has-session timeout is still reported as `reason: 'tmux-timeout'` /
  `checkSession` → `'timeout'`, not as a missing session. Because of this, the N2 residual
  (0.5.0-beta.0, "Known") is now ≤5 s per tmux call: a slow tmux can stretch one send further
  than before, but a healthy one is unaffected.
- **`@ist/terminal-backend` pinned at `0.4.0-beta.8`** (was beta.4; campaign baseline). Checked
  against the new backend behavior:
  - beta.7 throws `TerminalInvalidOptionError` on unknown option keys. Every key send-retry
    passes is on the allowlists: `pickBackend` {tmux, conpty}, tmux {prefix, exactMatch,
    quoteTarget, hasSessionRedirect, exec, timeoutMs}, conpty {prefix}, capture {ansi, lines,
    throwOnError}, sendText {bracketed}, sendKeys {asKeyName}.
  - beta.6 turned `supportsFeature` into an allowlist. send-retry does not call it.
  - beta.8 sends a trailing `;` of `sendKeys{literal}` as `-H 3b`. send-retry never uses
    `literal` (text goes through load-buffer/paste-buffer; keys are `Enter`/`Escape` names).
  - Result: the Linux tmux argv is byte-identical (golden tests unchanged).
- Tests: the hung-tmux assertions are unchanged; only the expected `timed out after 5000ms`
  message and one test's time budget (two sequential 5 s timeouts) changed.

## 0.5.0-beta.2 (2026-10-30) — prerelease (dist-tag `beta`)

### Fixed
- **E2 (regression vs 0.4.0, blocks stable): a send right after `isesh start` failed.**
  0.5.0-beta.0/1 refused any session younger than `YOUNG_SESSION_MS` (10s) at once with
  `not-ready` (nothing pasted, CLI exit 3); 0.4.0 waited until the target was ready. Owner
  decision 2026-10-30 — a **narrow exception to the 2026-10-20 fail-fast rule ("never wait")**:
  for a young session only, `sendWithRetry` now waits, bounded, until the input box is drawn and
  unchanged for `YOUNG_READY_STABLE_MS` (1s) — or the session turns 10s old with a box — then
  sends normally. Not ready within `YOUNG_READY_WAIT_MS` (15s, from the call's start) →
  `not-ready` / `not-ready`. Everything else stays fail-fast: a dialog (also during the wait) →
  `lost` / `dialog-open` at once; busy, box-occupied, no-echo, stuck unchanged. No wait when the
  session age is unknown, the session is old, or a young screen is a plain shell (not an agent).

### Added
- Options `youngReadyWaitMs` (default 15000; `0` = the beta.0/1 refusal) and `youngReadyStableMs`
  (default 1000); exports `YOUNG_READY_WAIT_MS`, `YOUNG_READY_STABLE_MS`; `SendResult.readyWaitMs`
  (`null` = no wait). Real-tmux tests (private server): send to a freshly started, still-booting
  fake TUI → waits, `submitted`, 1 Enter; never ready → `not-ready` within cap + 1s (default 15s
  and a custom 2s cap); young + dialog → `lost` at once; young + draft → `box-occupied`; young
  `cat` → no wait. The beta.0/1 young refusal tests now pin `youngReadyWaitMs: 0`.

## 0.5.0-beta.1 (2026-10-30) — prerelease (dist-tag `beta`)

### Changed
- **Backend chosen by `pickBackend`** (terminal-backend's OS switch) instead of a hard-wired
  `new TmuxBackend`: win32 → ConPtyBackend, everything else → TmuxBackend. Before this, Windows
  ran `tmux`. tmux options are unchanged (`_TMUX_OPTIONS` = messenger/basic: `prefix: ''`,
  `exactMatch`, `quoteTarget: false`, `hasSessionRedirect: false`, plus `timeoutMs`), so the Linux
  argv is byte-identical (golden test unchanged). Same call shape as messenger/basic.

### Fixed
- **QA C: a failed tmux call lost its cause in event logs.** exec errors read `Command failed:
  tmux paste-buffer …` with tmux's stderr on line 2, and `@ist/messenger-events` `reasonOf` keeps
  line 1 only (≤200 chars). Because of this, the 28 paste-buffer failures sent to dip-approval on
  2026-10-30 (17:54–18:01, sent by 0.4.1) were logged with no cause. `capturePane`, `pasteText`,
  `pasteTextBracketed`, `sendEnter` and `sendEscape` now rewrite the error message in place to
  `tmux <subcommand> failed: <stderr as one line> (<original first line>)`. stderr comes first so a
  200-char cut keeps it, and it is capped at `TMUX_STDERR_MESSAGE_MAX` = 500 chars. The full text
  stays on `.stderr`. The error class, `.code` and gate 5's reject behaviour are unchanged.
  Errors without stderr (timeout, ENOENT, maxBuffer) are left as they are.

### Added
- `annotateTmuxError`, `TMUX_STDERR_MESSAGE_MAX` exports. Tests: pickBackend picks tmux on
  Linux with the basic options, an injected executor is forwarded, and win32 resolves to conpty.
  A real tmux run on a private socket dir checks that load-buffer succeeds, paste-buffer fails,
  and the reason names paste-buffer plus stderr.

## 0.5.0-beta.0 (2026-10-30) — prerelease (dist-tag `beta`)

First published build of the 0.5.0 line: everything below down to the 0.4.0 entry (the
0.5.0 work of 2026-10-25 was never published on its own). Not stable: depends on
`@ist/terminal-backend@0.4.0-beta.4` (M3).

### Fixed — QA 2026-10-30 (msg-mgr-qa, master @ 99f38bd)
- **H1: send pasted onto an occupied input box.** A resend after `stuck` (the normal fail-fast
  retry) pasted a second copy onto the first → one merged submission reported as `submitted`; a
  human draft was merged into our message the same way, and the echo check could pass on old
  content (incl. a stale `[Pasted text` fold). `sendWithRetry` now matches the box (`matchBox`)
  at the one look and pastes only into an **empty** box:
  - exactly our text → handed to `submitIfBox` (Enter once, no second paste); result
    `reusedBox: true`, `boxState: 'ours'`.
  - anything else (`other` / `extra`) → `outcome: 'not-ready'`, new **`reason: 'box-occupied'`**,
    `boxState` set; nothing pasted, no Enter.
- **M2: a dialog / unreadable box after the Enter was reported as `stuck`** (`submitIfBox`), or
  as `unknown` without a reason (`sendWithRetry`, `sendEnterWithVerify`). A dialog drawn between
  the rules could even read as `submitted`. Now:
  - `submitIfBox`: new outcome **`unknown`** (no `stage`), `reason: 'dialog-after-enter'` or
    `'unobservable'`.
  - send: `outcome: 'unknown'` with new reasons **`dialog-after-enter`** / **`unobservable`**, and
    `SendResult.dialog`.
  - observation: a dialog in the box region is "no box" unless our text is still seen there.
- **M1: a capture error while the session was alive returned `''`** (0.4.1 rejected). `capturePane`
  now calls backend capture with `{throwOnError}` (backend `0.4.0-beta.4`) and rejects on ANY tmux
  failure, as 0.4.1 did — no session / no server / failure on a live session (e.g. stdout over the
  1 MB maxBuffer) / timeout. The empty-capture `has-session` re-check is removed (golden exception
  c resolved). The reject is now the backend's typed error (`TerminalSessionNotFoundError` —
  message `session not found: <name>` —, `TerminalCommandError` with tmux's `stderr`,
  `TerminalTimeoutError`) instead of exec's `Command failed: …` text.
- **M4: no time limit on a tmux call.** Every tmux call now has a limit, `TMUX_CALL_TIMEOUT_MS`
  (2000 ms, new export; backend `timeoutMs`: execFile timeout + SIGKILL). A hung tmux server can no
  longer make the fail-fast paths unbounded. On timeout each function keeps its 0.4.1 error class:
  `hasSession` → `false`, `capturePane` → reject, `paneInfo` → nulls (never throws), the others reject.
- **L1:** a failed `import('@ist/terminal-backend')` is no longer cached for the life of the
  process; the next call loads again.

### Fixed — QA 2026-10-30 2nd pass (msg-mgr-qa, master @ 29398ef)
- **N2: a has-session timeout read as "session does not exist".** Under heavy load a has-session
  slower than `TMUX_CALL_TIMEOUT_MS` is killed and `hasSession` returns `false`. `sendWithRetry`,
  `sendText`, `sendEnterWithVerify` and `submitIfBox` now use the new **`checkSession`**
  (`'exists' | 'missing' | 'timeout'`; a `false` that took ≥ the limit is a timeout) and report a
  timeout as `reason: 'tmux-timeout'` with error `Session "<s>" could not be checked: tmux
  has-session timed out after 2000ms (the session may exist)`. A missing session keeps the old
  message verbatim and no reason (`submitIfBox`: `no-session`). `hasSession` itself is unchanged
  (gate 5).
- **N1 verified, no change needed:** a real codex-cli 0.162.0 empty prompt reads as `empty`, not
  `box-occupied` — the placeholder "Ask Codex to do anything" is dim (SGR 2, dropped by
  `stripStyled`) and a blank line separates the composer from the footer. Real `tmux capture-pane
  -p -e` screens are kept as fixtures (`tests/fixtures/codex/`: empty, empty after a turn,
  occupied by a human draft). Real round trip: `sendWithRetry` → `submitted` (codex answered);
  with a human draft in the box → `not-ready` / `box-occupied`, nothing pasted.

### Added
- `checkSession`, `sessionCheckError`, type `SessionCheck` (exports). `DeliveryReason` and the
  `submitIfBox` reason gain `tmux-timeout` (N2).
- Gate 5 (N5): `pasteText` / `pasteTextBracketed` / `sendEnter` / `sendEscape` are pinned to reject
  in all four modes (no session / no server / command fails / timeout), with the executor's error
  passed through unwrapped exactly as 0.4.1's exec rejected; a hung tmux rejects with
  `TerminalTimeoutError` after `TMUX_CALL_TIMEOUT_MS`.
- `SendResult.boxState`, `reusedBox`, `dialog`. `DeliveryReason` gains `box-occupied`,
  `dialog-after-enter`, `unobservable`; `SubmitOutcome` gains `unknown` (consumers with an
  exhaustive switch, e.g. messenger-cli `SUBMIT_EXIT`, should map it).
- Gate 5 tests (`tests/tmux.errors.test.ts`): `hasSession` / `capturePane` / `paneInfo` error
  semantics vs 0.4.1 for no session, no tmux server, command failure and timeout (injected
  executor with the 0.4.1 shape as oracle, plus real tmux with a private empty socket dir running
  the verbatim 0.4.1 strings), and a hung tmux ending after `TMUX_CALL_TIMEOUT_MS`. Same result
  class as 0.4.1 in every case.
- Test seam `__setBackendLoaderForTests` (internal). Fake TUI modes `dialog-after-enter`,
  `ruled-dialog-after-enter`.

### Known issues
- **M3 — prerelease dependency:** `@ist/terminal-backend` is pinned to `0.4.0-beta.4`. Must move to
  a stable backend before this package goes stable.
- (M1 and M4 from QA 2026-10-30 are fixed above, with backend `0.4.0-beta.4`.)
- **N3 — a similar-sized human paste can be taken for ours.** A lone paste placeholder
  (`[Pasted text #N +k lines]`) counts as `ours` when its line count is within ±1 of our message
  (or its char count within max(5, 2%), for a `chars` fold). A large paste left in the box by a human with a similar
  size is then read as our earlier stuck send and submitted (Enter once, no second paste). Already
  possible through `submitIfBox`; since H1 plain `sendWithRetry` reaches it too. The fold hides
  the content, so it cannot be told apart from the screen. Not changed.
- **N6 — a timeout after the paste throws instead of returning a result.** If a tmux call times
  out (or fails) after the text was pasted (echo poll, Enter, observation), `sendWithRetry`
  rejects; the caller does not learn that the text may sit in the box. The next resend is safe:
  the H1 guard sees our text (`ours`) and only presses Enter. Not changed.
- **N2 residual — the 2 s limit is per tmux call, not per send.** A merely slow tmux (each call
  just under 2 s) can stretch one send to ~20 s; the ~5 s design bound holds only when tmux is
  healthy.

### 0.5.0 development (2026-10-25, unpublished — included in 0.5.0-beta.0)

#### Security (also released as 0.4.1)
- Session names are validated before they go into a `tmux` shell command (`src/tmux.ts` uses
  `child_process.exec` with the name unquoted). Names must match `[A-Za-z0-9._-]+`, otherwise
  `UnsafeTmuxArgError` is thrown and no shell is started (`paneInfo` returns nulls). `hasSession` now
  throws for an invalid name instead of returning `false`. `capturePane` rejects a non-integer `lines`.
  New exports: `UnsafeTmuxArgError`, `isSafeSessionName`, `assertSafeSessionName`.

#### BREAKING — fail-fast (owner decision 2026-10-20: the messenger never waits)
Affects direct library callers (sbot, inbox, messenger-cli). Every path now returns within a hard bound with a reason; retrying is the caller's decision.
- `sendWithRetry`:
  - No readiness wait. One look: no input box, or a session younger than 10s (`youngSessionMs`, default `YOUNG_SESSION_MS`) → new outcome **`not-ready`**, `reason: 'not-ready'`, nothing pasted (was: wait up to 15s).
  - Echo check ≤ 1.5s (`ECHO_MS`), no re-paste → `lost` / `no-echo` (was: up to 8s + one re-paste).
  - `maxEnterRetries` default **0** (was 2): Enter once, observe ≤ 3s (`OBSERVE_MS`) → `submitted` / `queued` / `stuck`.
  - Busy target not queued within 3s → `stuck`, new `reason: 'busy'` (was: wait up to 15s). No extra Enter.
  - Worst case ≈ 5s (was ≈ 45s).
- Options removed: `waitReady`, `readyTimeout`, `readyStableMs`, `readyBootWindowMs`, `bootWindowMs`, `echoTimeout`. Result fields removed: `ready`, `readyWaitMs`, `repasteCount`. Added: `sessionAgeMs`, `totalMs`.
- `submitIfBox`: options `busyMaxMs` and `stuckAfterMs` removed; observation is a fixed 3s window (worst case ≈ 3.5s); `reason: 'busy'` when stuck on a busy target.
- `sendEnterWithVerify`: option `bootWindowMs` removed; observation ≤ 3s.
- New exports: `ECHO_MS`, `OBSERVE_MS`, `RE_ENTER_AFTER_MS`, `YOUNG_SESSION_MS`.
- Types: `DeliveryOutcome` gains `'not-ready'`; `DeliveryReason` gains `'not-ready' | 'busy'`.

#### Added
- `submitIfBox(sessionName, text, opts?)` presses Enter once, and only if the input box holds exactly our message.
  - Outcomes: `submitted`, `queued`, `stuck`, `mismatch` (with `boxState` `empty`, `other` or `extra`), `dialog` and `unobservable`.
  - Before the Enter it makes two re-captures that must agree.
  - It never re-sends Enter. The observation window is 3s.
- Observer:
  - `QUEUED` box state and `queuedHasMessage`
  - `detectBusy`
  - `matchBox` and `boxContent` (exact box match; codex content stops at the first blank line)
- `SendResult.busy`, plus the `queued` outcome.

#### Fixed
- **A busy target was misjudged as `stuck`** (seen at 2026-10-20T09:45:55Z: 3 Enters, 31s, and the message had actually been delivered).
  - When the target is busy, Claude Code keeps our text in the box for a while (about 1–2.5s, longer under load) and then moves it to its queue (`ctrl+x ctrl+s to send now`).
  - send now reports `queued` (`delivered: true`).
  - Once the target has been seen busy, send never re-sends Enter (and, fail-fast, no longer waits beyond 3s).
- A Claude box found in scrollback, or one with a dialog drawn below it, is no longer taken as the live box: more than 8 non-blank lines below the bottom rule means stale. As a result, a dialog that appears later is detected.

#### Test fixture (`tests/fixtures/fake-tui.mjs`)
- Busy/queue mode: `FAKE_TUI_BUSY_MS`, `FAKE_TUI_QUEUE_DELAY_MS`.
- Idle hold before submit: `FAKE_TUI_SUBMIT_DELAY_MS`.
- Paste placeholder mode: `fold`.
- SIGUSR1 toggles a dialog.
- Footer counter `enters N`.
- `deaf` mode: box drawn, all input ignored (footer `deaf N` bytes) — no-echo path.

## 0.4.0 (2026-10-20)

### Fixed
- Delivery is now decided by reading the input box instead of checking whether the pane changed. 0.3.3 reported text left unsubmitted in the box as delivered.
- Bracketed paste (`-p`) by default. Without it, Claude and codex dropped the Enter after short multi-line messages.
- Enter is re-sent only while our text is still in the box (`maxEnterRetries`, default 2). Otherwise the outcome is `stuck`. A message that never appears in the box is reported as `lost`, and no Enter is sent.
- `waitReady`: wait for the input box before pasting.
- Dim text (Claude prompt suggestions) is ignored.
- A dialog open → nothing is typed (`lost`, `reason: 'dialog-open'`).
- `SendResult` gains `delivered`, `outcome`, `method`, `enterRetries`, `reason` and related fields. The soft-fail behaviour is kept.
