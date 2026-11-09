# Changelog

## 2.7.2 (2026-11-07)

### Fixed — two judgments on one approver at once (2026-11-07)

Seen on sbot-smon-mgr-pub-approver: one prompt was judged twice at the same time.
The second judgment found the approver session already there while it was still
starting, so it skipped the init wait and pasted at once; the first pasted 8 s
later. Neither request was submitted, and both ended as `approver-input-stuck`.

- One judgment at a time per approver session. A second one waits until the
  first has its decision. If the prompt it was for has closed or changed by then,
  nothing is sent and the decision is discarded, as when the prompt changes
  while judging.
- An approver that is being started is shared: a second caller waits for the
  same start, including the init wait. The approver is started once.
- No new time limit: the wait for a turn has none, like the judgment itself.

## 2.7.1 (2026-11-07)

### Fixed — a request left in the approver's input box waited forever (2026-11-07)

Seen on sbot-ssync-mgr-dev4-approver: `[Pasted text #1 +66 lines]` sat in the box
for 400 s+ while the judgment stayed in flight. A slow approver can draw the paste
after the one check about 3 s after the send, and nothing looked at the box again.

- While waiting for a decision, sbot looks at the input box every 5 s. If the
  request is there and the approver is not working, it calls `imessenger submit
  <approver> --text-stdin`, which presses Enter only if the box holds that text.
  Nothing is pasted again.
- Up to 5 calls per request. Still in the box after that: the box is emptied with
  C-u and the judgment escalates as `approver-input-stuck`.
- Needs messenger-cli ≥0.8.2. An older CLI fails these calls, so a late paste ends
  as `approver-input-stuck`.
- Still no time limit: a request that was submitted, or that never shows up in the
  box, waits as before.

## 2.7.0 (2026-11-04)

Stable release of the 2.7.0 betas (code identical to 2.7.0-beta.3). Since 2.6.10:

- tmux only via `@ist/terminal-backend` (tmux-dip, beta.0).
- Approver idle stop: idle approver sessions are stopped (memory leak, beta.1).
- `approver-input-stuck`: dim ghost text is ignored (beta.2). A late submit on
  a lagging approver TUI counts as submitted (beta.3).
- Changed (intended): approver input-box recovery is an extra Enter, then C-u
  and an escalation. There is no clear-and-resend and no Esc ×2 (beta.3).
- Security: wrapper bypass of SAFE / DENY fixed (from stable 2.6.11).

Details per beta below.

## 2.7.0-beta.3 (2026-11-04)

Published as a beta of 2.7.0 (these changes were drafted as 2.8.0).

### Fixed — `approver-input-stuck` on a lagging approver TUI (2026-11-03)

Seen on sesh-mgr-beta3 (running smon used sbot 2.6.10; claude-code v2.1.317).
The approver's transcript shows that the two "stuck" requests were not stuck:
the TUI applied the queued paste + Enter 5.9 s / 6.8 s after the send, after
2.6.10 had already judged them stuck at ~3 s. 2.6.10 then sent Esc ×2. The TUI
applied that Esc right after the late submit, which interrupted the request (it
was never answered) and put it back in the box. The next request then found
"an earlier sbot request" there, giving the 'before send' escalations. By the
time a human looked, the box was empty again.

- Already fixed on master by the 2.7.0-beta.3 recovery (74e24d7): no Esc ×2 any more
  (C-u never interrupts), and the extra-Enter rounds keep the request for
  ~11 s before escalating.
- New: `retryEnter` checks the box again before its busy check. When the late
  submit lands between the sendRequest check and the retry, the pane is busy
  with OUR request. Before this fix that escalated as "approver busy, no extra
  Enter"; now it counts as submitted.
- New test `session-input-lag-1103.test.ts`: a fake approver that applies keys
  in order after a paste delay, with screens built from the real v2.1.317
  approver screen (`fixtures/claude-2.1.317/approver-idle-after-clear.txt`).
  It covers 6.8 s and 5.9 s lag (decided, no Escape / C-u, nothing resent), a
  submit just before the retry (fails without the fix), and a lag beyond the
  window (escalates without interrupting, and the next request is not
  blocked). It also records the 2.6.10 Esc mechanism.
- Lag over the ~11 s window still escalates. Over 1131 approver requests since
  11-02, 33 took more than 10 s from nonce to submit; this time includes waiting
  for the previous `/clear`.

### Fixed — security: wrapper bypass of SAFE / DENY (from stable 2.6.11)

The fix from stable 2.6.11 (b40b0cd, tag v2.6.11), cherry-picked onto
master.
- `env -C/--chdir` and `-u/--unset` take a value, so `env -C /x rm -rf ~` →
  reject.
- `env -S` / unknown env options and `find -exec/-execdir/-ok/-okdir` →
  undeterminable (human).
- SAFE: `env` / `printenv` are approved only with no arguments. SAFE veto for
  `find -delete/-fprint*/-fls`, `rg --pre`, `sort --compress-program`, and
  `git fetch|pull|ls-remote --upload-pack|-u`.

### Changed (intended) — approver input-box recovery: extra Enter, then C-u

Affects the existing output-grammar path (all current users).

- Request still in the approver's input box after send + backup Enter (its text
  or the `[Pasted text #N …]` placeholder): the box is NO LONGER cleared and the
  request resent. Only Enter is pressed again (`RETRY_ENTER_DELAYS_MS` = 1s, 2s;
  box checked after each). The paste is already there, so a late Enter submits
  it once — nothing is duplicated. Still there → C-u empties the box and
  `approver-input-stuck` escalates ("Enter pressed 2 more time(s), still in the
  box, not resent; input box cleared (C-u)"). Seen 2026-10-30 on the sub-mgr and
  status-mgr approvers: under load the Enter arrives before the TUI has
  processed the paste.
- Clearing the box (a stale request before send, and the final clear above)
  uses C-u (up to 3 presses) instead of Esc ×2. Esc ×2 left the `[Pasted text]`
  placeholder in place, and on an empty box opened the rewind menu. A dialog left
  open afterwards still gets one Escape.
- Busy approver (`esc to interrupt`): no keys at all, as before.
- Removed: `RESEND_PASTE_SETTLE_MS` and the `settled` resend path. Added:
  `RETRY_ENTER_DELAYS_MS`, `CLEAR_INPUT_MAX_TRIES`.

## 2.7.0-beta.2 (2026-10-30)

### Fixed — `approver-input-stuck` false positives from ghost text

- Claude Code draws its input-box auto-suggestion in SGR 2 (dim)
  (`❯ ESC[2m…ESC[0m`). A plain capture showed it as typed input. The approver
  input-box checks (pre-send, after Enter, Esc ×2 clear, opt-in `/clear` check)
  now use an ANSI capture (`capturePane(…, { ansi: true })` → `capture-pane … -p
  -e -S -0`). `approverInputText` drops dim text before judging. Real (non-dim)
  leftovers such as `[Pasted text #N]` still count. `approverBlocker` and
  `approverBusy` strip escapes but keep dim text, because a dialog footer or
  status line may be drawn dim.
- New `screenText(raw, dropDim)` in approverScreen. It handles SGR (extended
  colours are skipped, so their `2` is not read as dim), OSC, and 2- and 3-byte
  escapes. It uses the same logic as send-retry `stripStyled`, so the two are
  candidates for a shared helper.
- New argv only (golden entry added): the `-e` capture. The existing plain
  `capturePane` argv is unchanged.

### Error behavior (tmux-dip gate)

- The tmux.ts wrappers catch errors explicitly: `[]` / `false` / `null` / `''`
  stays the result whatever the backend's error policy (G1/G2).
- `error-semantics-real-tmux.test.ts` runs the legacy and migrated helpers side
  by side on real tmux (no-session / no-server / no-tmux). It uses a private
  mkdtemp `TMUX_TMPDIR`, creates and kills its session only through the backend
  (no kill-server), and leaves the temp dir in place.

## 2.7.0-beta.1 (2026-10-30) — approver idle stop (memory leak)

`sbot-*-approver` sessions stayed up until the watch was released, so up to 24
`claude` processes (250–350 MB each) built up.

### Changed

- **Idle stop** (`SessionStrategy`, new option `idleStopMs`, default
  `DEFAULT_APPROVER_IDLE_STOP_MS` = 30000, 0 disables): the approver is still
  created when a request arrives. When its last in-flight decision ends, a timer
  starts. If no new request comes within `idleStopMs`, sbot runs `isesh stop`
  and the context is dropped; the next request starts a fresh session. A request
  inside the window reuses the same session and context, and the timer restarts.
  The timer starts on every outcome: decision, escalate, send failure, or a
  throw.
- **No `/clear` between decisions**: `clearAfterDecision` now defaults to
  `false` (owner policy: do not depend on CLI-specific commands). A stale
  decision is still rejected by the per-request nonce. `clearAfterDecision: true`
  still turns the old behavior on.
- **Shutdown**: `cleanup(target)` and `cleanupAll()` also stop an approver that
  is waiting for its idle stop, including one that was reused rather than started
  by this instance. Its timer is cleared.
- **Orphan sweep** (new `sweepOrphanApprovers()`): runs at construction (daemon
  start) and on `cleanup()` (watch release). It stops `ist--sbot-<target>-approver`
  sessions whose target `ist--<target>` no longer exists. Approvers whose target
  is alive are never touched (another daemon may own them), and neither are
  approvers with a decision in flight here. The sweep never throws.

### Tests

- New `approver-idle-stop.test.ts` (12 tests).
- `session-input-stuck-2.6.8.test.ts` now sets `clearAfterDecision: true`
  explicitly, because the default changed. Its assertions are unchanged.

## 2.7.0-beta.0 (2026-10-30) — tmux-dip: tmux only via @ist/terminal-backend

### Changed

- `src/tmux.ts` and the five `spawnSync('tmux', …)` calls in `SessionStrategy`
  (backup Enter, Esc ×2 input-box clear, menu-closing Escape, `/clear` + Enter)
  now go through `@ist/terminal-backend` (`^0.4.0-beta.1`, `pickBackend`: tmux
  on Linux/mac, ConPTY on win32). New `src/terminal.ts` holds the two target
  conventions (`=ist--name:W.P` for tmux.ts, bare `ist--name` for the approver).
  The arch-lint `guard:tmux` count for sbot drops from 15 to 0.
- The tmux argv is byte-identical to before. `golden-tmux-argv.test.ts` and
  `golden-session-argv.test.ts` lock it: the golden tables were captured from the
  legacy shell strings parsed by a real bash, and they pass unchanged after the
  migration.
- **API (breaking for library users of the tmux helpers):** `isTmuxAvailable`,
  `sessionExists`, `listSessions`, `capturePane`, `captureVisiblePane`,
  `sendKeys`, `sendKey`, `sendApproval`, `sendRejection` and `sendEscape` now
  return Promises. Their error results are unchanged (`false` / `''` / `[]` /
  `null`). No workspace package imports them. The CLI (`sbot list`, `sbot decide`)
  awaits them.
- Intentional backend behavior (gate 4): `$VAR`, `$(…)` and backticks in
  `sendKeys` text reach the pane literally. The old shell expanded them.
  `sendKey` sends a tmux key name. A key with an unquoted control operator
  (`;`, `|`, `$(…)`) is refused and returns `false`. An unescaped `"` in
  `sendKeys` text is now sent as is. Before, it ended the shell quote.
- Unchanged: the approver request still goes through `@ist/basic-messenger`
  `^0.3.1` (not upgraded in this release).

## 2.6.10 (2026-10-24) — B5: approver input-box recovery

> Also ships commit e401f84 from another session
> (`docs/cli-hardcode-inventory-2026-10-23.md`). It is an inert docs file with
> no code or dependency change.

### Fixed — `approver-input-stuck` storms

- **Cause**: a request pasted into the approver could stay in the input box
  (`[Pasted text #1 +N lines]`) when both Enters were swallowed. sbot then
  escalated without any recovery. Every later request to that approver (one per
  target session, re-called every ~6 s) escalated `before send` until a human
  pressed Esc twice. On 2026-10-24 there were 65 `after Enter` and 16
  `before send` escalations, 25 of 31 of them on warm approvers.
- **Recovery** (`SessionStrategy.decide` / `sendRequest`, new `clearInputBox`):
  - Stale request in the box before send: Esc ×2, re-check, then send normally.
    If it is not cleared, escalate.
  - Request stuck after Enter: Esc ×2, then resend ONCE (paste without Enter,
    wait `RESEND_PASTE_SETTLE_MS` 1 s, Enter). If it is stuck again, clear the
    box (so the next request is not blocked) and escalate.
  - Never on a busy approver (`esc to interrupt` on the status line, see
    `approverBusy`): Esc would interrupt its turn, so it escalates as before.
  - A menu left open by the double Esc is closed with one more Esc.
- The previous decision's `/clear` is awaited, per approver pane, before the
  next request is pasted. It used to run fire-and-forget and could race the
  next request.

## 2.6.8

### Fixed — request left unsubmitted in a cold approver's input box (8–9 min stall)

- **Cause** (`architecture/sbot-slow-judge-2026-10-20.md`). `@ist/basic-messenger`
  0.2.3 pasted the request without bracketed paste (`paste-buffer` without
  `-p`). Claude Code swallowed the first Enter after the multi-line text, so the
  request sat in the approver's input box until sbot's later `/clear` + Enter
  submitted it (with `/clear` appended: a context leak).
- **Fix.**
  - Dependency `@ist/basic-messenger` `^0.2.3` → `^0.3.1` (bracketed paste).
  - After the request's Enter (+ backup Enter), the approver pane is captured
    **once** (~3s). If the input box still holds the request (its nonce,
    `[SBOT_REQ]` / `[PERMISSION REQUEST]`, or the `[Pasted text …]`
    placeholder), sbot presses no further Enter, does not wait, does not send
    `/clear`, and escalates `approver-input-stuck: …`.
  - Before sending, an earlier sbot request still in the box also escalates
    `approver-input-stuck` (nothing is pasted on top of it).
  - After `/clear`, the same one check runs; leftover text is only logged
    (no keys are resent). It does not delay the decision.
  - The fixed init wait is now the constant `APPROVER_INIT_WAIT_MS` (10s,
    unchanged); also `BACKUP_ENTER_DELAY_MS`, `SUBMIT_CHECK_DELAY_MS`.
- New pure helpers in `approverScreen.ts`: `approverInputText`,
  `approverInputHoldsRequest`.
- Tests: `src/__tests__/session-input-stuck-2.6.8.test.ts` (stuck → escalate,
  normal submit → approve, stuck before send, `/clear` check; no tmux).

## 2.6.7

### Fixed — `SessionStrategy.cleanup()` left approvers running for all but the first target

- **Cause.** `sessionCreated` was a single boolean. `cleanup(A)` reset it, so
  a later `cleanup(B)` returned early and `sbot-B-approver` was never stopped.
- **Fix.** Created approvers are tracked as `Map<approverName, Set<target>>`.
  `cleanup(target)` removes the target and stops the approver only when no
  target uses it any more, so a shared fixed-name approver
  (`approverSession` option) is stopped once, after its last target.
  Repeated `cleanup()` is a no-op. Approvers that already existed (not started
  by this instance) are still never stopped.
- **New.** `cleanupAll()` stops every approver this instance started
  (idempotent; also removes the inline temp profile).
- Tests: `src/__tests__/session-cleanup-2.6.7.test.ts` (several targets, shared
  fixed-name approver, duplicate stop; no tmux).

## 2.6.6

### Fixed — regex literal `/.*/` in code arguments flagged as "secret dir .ssh/"

- **Cause.** In `npx tsx -e "… /.*/.test(t) …"` the code argument is a path
  operand candidate. Split on `/`, the JS regex literal `/.*/` became the path
  component `.*`, which glob-matched `.ssh`. `findSensitivePath` returned
  `secret dir .ssh/` and the request went to a human
  (`smon-mgr-approval-20261010-105703-981`).
- **Fix.** A wildcard component whose only literal text is dots (`.*`, `.??*`,
  `*.*`, `**`) names nothing in particular, so it no longer matches a
  dot-named secret (`.ssh`, `.aws`, `.gnupg`, `.npmrc`, `.env`, …). This
  extends the 2.6.3 rule "a wildcard counts only when it points at a secret".
- Still detected: literal paths (`.ssh/id_rsa`, `~/.ssh`, `~/.npmrc`, `.env`,
  code that reads `/home/u/.ssh/id_rsa`), globs carrying a secret's name
  (`~/.ss*/id_rsa`, `~/.*rc`), a dot-wildcard dir followed by an ssh key name
  (`~/.*/id_rsa`, `~/.*/id_*` → `secret dir .ssh/`), and
  `~/.*/credentials` (now reported as `credential-like file credentials`).
- Tests: `src/__tests__/sensitivePath-2.6.6.test.ts` (real case included).

## 2.6.5

### Install / upgrade — REQUIRED one-time step per machine

After installing or upgrading to 2.6.5, the machine's owner must run this once:

```sh
sbot approver-setup          # opens Claude in ~/.ist/sbot/workspace
                             # → choose "Yes, I trust this folder", then type /exit
sbot approver-setup --check  # exit 0 = trusted, exit 1 = not yet
```

- Without this step, the approver cannot judge anything. Every bot judgment
  escalates to a human with the reason `approver session shows a folder trust
  dialog — request not sent; … run \`sbot approver-setup\` once …`.
- After the folder is trusted, close any approver still on the trust screen
  (`tmux kill-session -t ist--sbot-<worker>-approver`), and smon starts a new
  one.
- Tools can check this themselves: `approverWorkspaceTrusted()` and
  `approverWorkspace()` are exported from `@ist/sbot` (see README).

### Fixed — approver sessions quit at start in untrusted worker folders

- **Cause.** The approver (judge) session was started in the worker's folder
  (`-w`). If that folder was not trusted, Claude Code showed its folder-trust
  dialog, where `❯ No, exit` is selected by default. The judge request and its
  backup Enter selected "No, exit", claude quit, and the request escalated as
  `approver session gone` (2026-10-10, `senior-ai-talk`: created 5:59:24,
  gone 5:59:37).
- **Fix.**
  - Approver sessions now always start in one fixed, neutral folder:
    `~/.ist/sbot/workspace` (`approverWorkspace()`).
    - Approvers use no tools, so the location does not matter.
    - The worker repo's `.claude` settings are no longer read.
    - `SessionStrategy`'s `workspace` option and `SessionJudgeOptions.workspace`
      are ignored and deprecated.
  - The trust dialog is never accepted automatically, and sbot never writes
    `~/.claude.json`.
  - Before each request, sbot looks at the approver's visible pane. If it
    shows the trust dialog, or any other dialog footer at the bottom, nothing
    is sent: no request, no Enter, no `/clear`. The request escalates with a
    reason. For the trust dialog the reason names the folder and the fix.
    - The judge adapter returns `{ aborted: 'approver-dialog' }` in this case.
  - New command `sbot approver-setup` trusts the folder once, by hand. It
    starts the CLI in the folder in the foreground, the owner chooses "Yes, I
    trust this folder" and types `/exit`, and then the command checks the
    result by reading Claude's state file. It never writes that file.
    `--check` only reports whether the folder is trusted.
- Measured on v2.1.296: the neutral folder is untrusted at first, and trust is
  not inherited from parent folders, so `sbot approver-setup` must be run once
  per machine.

### Fixed — WebFetch permission dialogs reported as "unparseable"

- Claude Code v2.1.296 shows a `Fetch` dialog with the lines
  `Claude wants to fetch content from <domain>` and `url: <url>`, ending with
  `Do you want to allow Claude to fetch this content?`.
- These dialogs are now recognised as `type: 'fetch'`, `action: 'fetch'`, with
  the URL as `target`.
  - A long URL that wraps onto the next line is joined back together.
  - If no URL is found, the request is still typed `fetch`, with no target.
- `PermissionRequest.type` gains `'fetch'`. sbot's safety check returns
  escalate for this type, so it is never auto-approved as SAFE.
- Fixture: the real escalation `edu-mgr-r-mcp-20261010-085847-038`.

## 2.6.4

Bug fixes only. The structure is unchanged.

### Fixed — whole commands flagged "truncated" because of stale scrollback headers (bashHeader)

- **Cause.** smon captures the pane with `capture-pane -S -50`, so it reads
  50 lines of scrollback. Claude Code v2.1.296 leaves stale
  `● Bash(…)` / `⎿ Waiting…` lines from earlier tool calls in that scrollback.
  `extractBashHeader` cross-checked the dialog body against the FIRST pending
  header. That header was the stale one, so the check failed and the request
  was marked `truncated: true`. On 2026-10-10 this sent 40 of 69 bash
  escalations to a human, even though the whole command was on screen.
- **Fix.**
  - When the whole dialog frame is visible, its text is the complete
    command and no header cross-check is done. A complete frame has: the
    title, a short description, the opening and closing `╌` separators, and
    then either `This command requires approval`, or a short `│` warning note
    followed by `Do you want to proceed?`. Same rule as smon-approval 0.6.6
    `dialogCompleteness`.
  - Layouts without the frame (v2.1.283) still get the cross-check. It now
    passes when ANY pending header matches the body.
  - No frame and no matching header, or the title scrolled off: still
    `truncated`, as before.
- Fixtures: two real dialogs from `escalations-1010`, with the stale header
  added in the test.

### Changed — no time limit on bot judgments (owner decision 2026-10-10)

- `SessionStrategy` no longer escalates because time has passed. The old
  default was 40 s (`timeout`), and the `timeout` option is now ignored and
  deprecated. The wait ends only when one of these happens:
  1. The decision with this request's nonce arrives.
  2. The approver session no longer exists. Result: `escalate`,
     reason `approver session gone`.
  3. The prompt being judged closed or changed. The target pane is
     re-captured on every poll. It counts as the same prompt when the dialog
     tail is unchanged, or when the same type and target are detected again.
     Result: `escalate` with `discarded: true` (new `ApprovalResult` field),
     reason `target prompt closed or changed — decision discarded`. Callers
     should drop it. `escalate` is used because it is fail-safe: it never
     sends keys.
- Judge (P3 module):
  - `JudgeConfig.timeoutMs` is removed. A legacy key in the config is ignored.
  - `JudgeLLM.ask` no longer takes `timeoutMs`. It accepts an optional
    `stillPending()` and can return `{ aborted: 'approver-gone' | 'prompt-changed' }`.
  - `Judge` accepts `stillPending(req)`. A prompt that changed gives a
    `discarded: true` escalate.
  - `SessionJudgeDeps.now` is removed.
- The bot prompts now say: "do not spend much time, judge quickly, and if you
  are not sure, escalate immediately". This is in the request message, the
  auto-appended inline protocol, `JUDGE_GUIDELINES` and
  `docs/judge-prompt.md`.

### Fixed — escalation messages no longer cut the text (notifier)

- `TARGET_MAX = 80` and the 300-character line budget are removed. The
  approval target and the reason are sent in full. This is the same rule as
  smon-core 0.4.1.
  - A multi-line target keeps its line breaks as JSON `\n`, so the message is
    still one line.
  - Anti-spoofing is unchanged: fields smon controls come first, free text is
    JSON-quoted, and `target` is the last field.
- `target_truncated=1` now appears only when the producer flagged the
  request (`request.truncated`). It is no longer set because of length.
- No detail file is written any more, because nothing is cut.
  `escalationNeedsDetail` now always returns `false`. `ESCALATION_LINE_MAX`
  is still exported but is deprecated and not enforced. Idle notifications
  are also no longer cut.

## 2.6.3

### Fixed — wildcards flagged as sensitive only when they point at a secret

- Rule: a wildcard is sensitive only when its literal text names a secret
  (`*rc`, `.ss*`, `cred*`, `*token*`) or it sits under a secret directory
  that is named literally (`~/.ssh/*`). A wildcard that could merely match a
  secret is no longer flagged.
- `~/.ist/…` globs count only when their literal letters (extension
  excluded) still match a credential name.
  - No longer flagged: `~/.ist/smon/escalations/*`, `~/.ist/sessions/*.json`.
  - Still flagged: `cred*`, `au*`, `*tok*.json`.
- `~/.config/*` no longer counts as `.config/gh/`. `~/.config/g?/…` still does.
- Kept from 2.6.2:
  - find fnmatch: `find . -name '*rc'` is still flagged as `.npmrc`.
  - The `*/.claude/settings*.json` case.
- Regression set: the real `sensitive-path` escalations of 2026-10-09 are in
  `fixtures/sensitive-path-1009.json`. That is 20 cases: 18 false alarms that
  now pass, and 2 true positives (`~/.npmrc`, `~/.ssh/config`).
- Over all 1710 unique bash commands in that audit, only 3 verdicts change, and
  all 3 are the `~/.ist` false alarms.

### Fixed — "truncated on screen" false positives and command extraction (bashHeader)

- **Display width.** The pane width and the hard-wrap test now use terminal
  display width. 한글 and other full-width characters count as 2 columns.
  Before, `.length` was used, so a full-width wrapped 한글 line looked short
  and got a spurious newline.
- **Header recognition.** Only `● Bash(` at column 0 counts as a tool-call
  header, and only `⎿ Waiting…` at column 2 or less counts as its pending
  marker.
  - Indented copies are screen text quoted inside tool output, for example a
    manager reading an escalation file or a tmux capture.
  - Before, such a copy was taken as the first pending header. The body/header
    cross-check then failed and the command was reported as truncated.
- **Elided header.** A header elided in the middle is compared only up to its
  `…`.
- **Warning notes.** In the 2.1.286+ layout, the command is the text between
  the first pair of `╌` separators.
  - Claude Code's own note after the closing separator is no longer extracted
    as the command. Example: `│ sed command contains operations that require
    explicit approval…`.
  - Real case: escalation `smon-mgr-20261009-104411`.
- **Finished headers.** A `● Bash(…)` header followed by a tool result
  (`⎿ <output>`) is a finished call.
  - Without a dialog title or body, `detectPermissionRequest` now returns null.
    It no longer re-captures the old command from a manager screen whose tool
    output quotes "Do you want to proceed?".
  - Real cases: `102817`, `102846` and `a-approval-113705`.
  - `BashHeaderResult.headerCompleted` is new and optional.
- Fixtures:
  - `fixtures/escalations-1009/*.screen.txt`: 7 real escalation screens.
  - `fixtures/claude-2.1.295/korean-wordwrap-pending.txt`: a live capture.
- New export: `displayWidth`.

### Changed — the bot judge session uses no tools (prerequisite for lockdown)

- Inline and auto-generated judge profiles no longer carry
  `permissionMode: bypassPermissions` or `allowedTools: [Bash]`. They now carry
  `permissionMode: dontAsk`.
  - In `dontAsk` mode Claude Code refuses every tool that is not pre-approved,
    and it does so without a permission prompt.
  - So a judge never stops on an approval dialog, and managed
    `disableBypassPermissionsMode` cannot break it.
- Judges do not use tools anyway. Over 14 days there were 563 sessions and
  699 decisions with 0 `tool_use`.
- New export: `JUDGE_PERMISSION_MODE`.
- Not covered here:
  - `claude --tools ""` would remove tools completely, but isesh profiles
    cannot pass it yet.
  - The shipped `~/.ist/profiles/sbot*.md` files are not changed by this
    package.

## 2.6.2

### Fixed — find patterns match dot-names again (2.6.1 regression)

- 2.6.1 applied bash rules (dotglob off) to every glob operand. That dropped
  a protection: `find . -name '*rc' -exec cat {} \;` was no longer flagged,
  although find does match `.npmrc` there.
- `compMatches` now has two modes: `shell` (dotglob off) and `find` (dot-names
  included).
- The values of find's `-name`, `-iname`, `-path`, `-ipath`, `-wholename`,
  `-iwholename`, `-lname` and `-ilname` use `find` mode, for their last
  component only:
  - Earlier components keep shell rules, so
    `-path '*/.claude/settings*.json'` still does not report `.ssh`.
  - A last component made only of wildcards (`-path 'x/*'`, `-name '*'`) keeps
    shell rules, so not every find is flagged.
- `sensitivePathReason(raw, home, mode?)` takes an optional mode. The default
  `'shell'` keeps behaviour unchanged for existing callers.

## 2.6.1

### Fixed — false "secret dir .ssh/" reason for globbed paths

- Before, in `sensitivePath.compMatches`, a glob component that did not start
  with `.` (`*`, `?ssh`, `*rc`) also matched dot-names. As a result,
  `find … -path '*/.claude/settings*.json'` escalated as `secret dir .ssh/`.
- Matching now follows bash with dotglob off: only a component that starts
  with `.` can match a dot-name. `~/.ss*/id_rsa` and `~/.*rc` are still
  flagged.
- Regression test: the real escalation command from
  `smon-mgr-a-core-20261009-080825-481`.

## 2.6.0

### Fixed — plain prompts misread as multi-select

- Before, `parseClaudePromptOptions` searched the whole screen tail for `[ ]` or
  `[x]`. A bracket in the echoed command (for example `grep -oE '^[ ]*...'`)
  turned a plain `1. Yes / 2. No` prompt into multi-select, and smon then
  escalated it.
- Checkboxes now count only on numbered option lines, before or after `N.`.
- The "space to toggle" hint is ignored inside the `│` command box.
- Regression tests cover a real xref escalation screen, an echoed markdown
  checklist, and genuine multi-select prompts.

### Added — judge I/O schema (`src/judge`, exported from `lib`)

- **Input:** a `JudgeRequest` that does not depend on any one CLI:
  - pending item and session identity
  - the whole prompt window
  - gate result (`pass|hold|block|none`) and its entry
  - fixed principles and the respond format
- **Output:** a `JudgeOutput`, one of:
  - `{mode:'input', text, enter}`
  - `{mode:'cancel-reply', reply, once?}`
  - `{mode:'escalate', why}`
- **Wire grammar:** `[SBOT_DECISION] <nonce> input|cancel|escalate|abstain`,
  with JSON-quoted fields. The legacy `select`/`approve` forms are parse
  errors and escalate.
- **Gate guards (no screen parsing):**
  - `hold` escalates without calling the LLM.
  - `block` refuses input.
  - `pass` combined with cancel escalates.
- **Answer cache:** keyed by window signature, for `input` answers only.
  - TTL/LRU, scoped per session or per crew.
  - An entry is evicted when its outcome fails.
- **Model tiers:** confirm and judge tiers are set in
  `~/.ist/sbot/config.json` under `judge.*`.
- **Session `JudgeLLM` adapter:** one approver session per tier.
- **Docs:** `docs/judge-prompt.md`.

## 2.5.0

This release changes signatures (see below).

### Changed — notifier API is now async

- `sendNotification(...)`, `Notifier.escalate(...)` and
  `Notifier.sendIdleNotification(...)` now return **`Promise<boolean>`** instead
  of `boolean`. `true` means delivered. No callers in the smon repo, since smon
  uses `@ist/smon-core`. External consumers must `await`.
- **imessenger exit codes:** exit 6 is no longer treated as "queued = success".
  - Exit 5 (REJECTED_WAITING) and exit 6 (BUSY) are retried with backoff (about
    2 minutes), only when `imessenger --version` is 0.5.0 or later.
  - Older or unknown versions get a single attempt plus a one-time warning,
    because they can type into an undetected dialog.
  - Any other exit code fails at once.
- **One send in flight per target:** identical messages are not queued twice
  (`src/deliver.ts`, the same implementation as smon-core `messenger.ts`).
- `formatEscalationMessage` produces **one line**:
  `[smon] ESCALATE <session> <type>:<action> [screen=<file>|unavailable] [target_truncated=1] risk=<r> reason="<json>" [full="<json>"] target="<json>"`.
  - Free text is JSON-quoted and the target comes last, so a target cannot
    spoof extra fields.
  - When the target or reason is cut, the full text goes to
    `~/.ist/smon/escalations/<session>-<ts>.txt` (directory 0700, file 0600,
    deleted after 7 days, newest 50 kept per session).
  - If that file can't be written, the full text is inlined as `full=`.
- New: `escalationFile.ts`, which writes and prunes these files.
  `EscalationMessage` gains the optional fields `screen` and `full`.

## 2.4.0

### Added (all additive / non-breaking)

- **Built-in rule introspection (WS1)**: `DANGEROUS_PATTERNS`, `SAFE_PATTERNS`,
  and `SAFE_PATH_PATTERNS` are now exported from `@ist/sbot`, plus a new
  `getBuiltinRules(): { dangerous: string[]; safe: string[]; safePath: string[] }`
  helper returning each rule's regex `.source`. Existing `isDangerous` / `isSafe`
  exports are unchanged.
- **Inline custom approver prompt (WS3)**: `SessionStrategy` accepts
  `customPromptText?: string` and `customProfileFile?: string`. When
  `customPromptText` is set, a temporary profile (sbot frontmatter +
  `bypassPermissions`, `detect:false`, `allowedTools:[Bash]`, `profile-inherits:_base`
  + the given body + an auto-appended `[SBOT_DECISION]`/`[SBOT_REASON]` nonce-echo
  protocol) is written under `~/.ist/profiles/sbot-tmp-<sanitized>.md` and used as
  `-p <name>`, then deleted on `cleanup()`. `customProfileFile` uses an existing
  profile by name (or copies it to a temp profile if outside the profiles dir).
  The legacy `profile` path is unchanged (backward compatible).

### Hardening (QA fast-follow)

- **customProfileFile graceful degradation**: an unreadable / missing
  `customProfileFile` no longer re-throws on every `decide()`. It now warns once
  and falls back to the named `profile` (default `sbot`), caching the fallback so
  repeated calls don't retry the failing read.
- **Stale temp-profile sweep**: on `SessionStrategy` construction, `sbot-tmp-*.md`
  profiles orphaned by a prior SIGKILL/crash (older than
  `STALE_PROFILE_MAX_AGE_MS`, default 1h) are swept, once per profiles dir per
  process. Exposed as `cleanupStaleInlineProfiles(dir, maxAgeMs?)`.
- **Protocol footer grammar**: `INLINE_PROTOCOL_FOOTER` now advertises the full
  decision grammar (approve/reject/escalate/abstain/select/multiSelect/text/
  selectThenText) matching `formatRequest()`, and notes that the per-request
  message is authoritative.
