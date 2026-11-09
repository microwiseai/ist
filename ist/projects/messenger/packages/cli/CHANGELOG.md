# Changelog

## 0.8.2

### Changed
- **`@ist/send-retry` `^0.5.2`** (owner decision 2026-11-04): an input box that already holds other text (a human
  draft, leftovers — log `boxState` `other`/`extra`) is no longer refused. `send` pastes onto it and one Enter
  submits both (exit 0 when submitted). 0.8.0–0.8.1 got `not-ready` / `box-occupied` → exit 3, "the input box
  already holds other text; nothing typed". That message and branch are removed; `not-ready` (exit 3) now means only
  "no input box yet". A box holding exactly our stuck text is still Entered once without a second paste
  (`reusedBox`), and a dialog still refuses (`dialog-open`).

## 0.8.1

### Fixed
- **`cancel` could send Escape to another session (QA H1).** 0.8.0 used `has-session -t X` / `send-keys -t X Escape`,
  which tmux prefix-matches: with only `ist--m10` alive, `cancel m1` reached `ist--m10`. Now the exact v0.7.3 argv
  (messenger-cancel 0.2.0 → send-retry 0.3.3): `has-session -t =X`, `send-keys -t =X: Escape`, `capture-pane -t =X: -p`.
  The regression-gate test pins this form.
- **A command with a pipe on its own line (QA M1).** The command-block parser also stripped an ASCII `|` at line
  start/end, so `cat a.log` / `| grep err` became `cat a.log\ngrep err`: `--expect-command` with the pipe was refused
  (exit 8) and `imessenger sig` / the gate's screen sig differed from smon's `targetSig`. Only the frame borders `│ ┃`
  are stripped now. New contract vectors (from smon-core 0.5.0-beta.1 `targetSig`) in `test/fixtures/targetSig.v1.json`.
- **`pending` exit codes (QA M2).** "Pending" and "error" no longer share exit 1: 0 done, 1 usage error, 2 could not
  tell (every scanned session unreadable — also without `--exit-code`; with `--exit-code` also nothing pending but some
  unreadable), 3 pending (`--exit-code`). Unreadable sessions are named on stderr.
- **`key --expect` on Windows claude dialogs (win-dev Surface e2e F-a).** Windows draws the cursor as `>`
  (`> Yes, I trust this folder`, `> 1. Yes`); the focused-line parser knew only `❯` / `›`, so `Down Enter --expect
  "Yes, I trust"` sent Down and held Enter (exit 8, "no ❯/› line found"). When no `❯` / `›` line exists, the focused
  line and options now come from messenger-status 0.5.0 `parseDialog` (M6: `>` only inside the detected dialog
  region, never a transcript `> …` prompt line). Linux screens are judged as before. Fixtures: the Surface screens.
- A `key` stopped before the confirming key prints `Already sent: <keys>` (also for the dialog-pin / --expect-command
  checks) and logs `alreadySent`. The keys are not undone (an undo key could be another choice).
- `npm run lint` works again (ESLint 9 flat config `eslint.config.mjs`, typescript-eslint recommended) (QA M3).
- `send --file <path>`: the size is checked with `stat` before reading (QA L5).
- The `cancel <s> <message>` usage hint is English only (QA L7).

### Changed
- `@ist/messenger-inbox` removed from the dependencies (never imported).

### Documented
- **Known limitation (Windows), QA H2:** caller identity for the escalation gate is Linux-only, so on Windows every
  caller (smon included) is `unknown` → on an escalated command dialog, or any command dialog while smon is down,
  `key` / `approve*` exit 10 for everyone. Unchanged (fail-closed), now in README / `docs/design/key-gate.md` §3.1 and
  pinned by tests. The Windows policy is open.

### Backlog (0.8.x, from QA; not changed in 0.8.1)
- L1 One malformed `stableAllow` entry invalidates the whole `approval-approvers` key (every approver loses rights).
- L2 If marking a `stableAllow` entry used fails after the keys went out, the entry stays usable (warning, exit 0).
- L3 Consuming an entry matches without `cwd`: with two entries for the same session + sig, the wrong one can be used.
- L4 The check before the confirming key does not recompute the sig; the dialog fingerprint covers only its head
  (≤ 20 lines).
- L5b `pending` captures every session at once (no concurrency limit). Also: `send --file -` reads all of stdin before
  the 1MB check.
- L6 `readApprovalConfig` swallows errors: the log cannot tell istate down from a malformed key.

## 0.8.0

### Dependencies (stable, Windows-capable)
- `@ist/basic-messenger` ^0.5.0, `@ist/messenger-status` ^0.5.0, `@ist/send-retry` ^0.5.1,
  `@ist/messenger-inbox` ^0.1.2 (all on `@ist/terminal-backend` ^0.5.1: tmux on Linux with the same argv,
  ConPTY on Windows, `m1` ↔ `ist--m1`, read calls never boot a supervisor, unreachable = no session).
- `@ist/messenger-cancel` removed: it still called tmux through send-retry 0.3. `cancel` moved to src/cancel.ts
  (Windows: basic's primitives). Log `keys` = the Escapes that actually went out.
  **Correction (0.8.1):** 0.8.0 sent the bare `-t X` form on Linux, not v0.7.3's exact-match `-t =X` / `-t =X:`
  (send-retry 0.3.3). Fixed in 0.8.1.
- `key` / the re-check captures on Windows go through basic's primitives (`sendKey` / `sendLiteral` /
  `capturePane`); Linux keeps the direct tmux argv.

### Changed (send-retry 0.5 fail-fast, owner decision 2026-10-20)
- `send` presses Enter **once** and watches the box for 3s (worst case about 5s). A message still in the box is
  `stuck` (exit 3; finish it with `submit`). 0.7.x pressed Enter up to 2 more times.
- New outcome `not-ready` → exit 3, reason `not-ready`, nothing typed: no input box yet, or the box already holds
  other text (`reason box-occupied`, log `boxState`). `reusedBox`: the box already held exactly our text → not
  pasted again, one Enter.
- `submit` outcome `unknown` (Enter pressed, then no box readable: a dialog opened or a redraw) → exit 0 with
  "delivery not confirmed" on stderr, like `send`'s observed `unknown`.

### Added
- **CLI kind from the session's sesh config**: `cli` in `~/.ist/sesh/configs/<name>.json` → `claude` / `codex` /
  anything else `other`, passed to send-retry (`opts.cli`, 0.5.1) for `send` and `submit`; log `targetCli`. No
  field / no file → send-retry detects it from the screen as before.
- **`send --file <path>` / `--file -` (stdin)**: the message from a file instead of the command line (Windows
  limits a command line to about 8KB, M9). Trailing line breaks dropped; empty / unreadable / > 1MB → exit 1.
- **`imessenger pending [session|pattern ...] [--json] [--full] [--exit-code]`**: read-only list of open dialogs
  (messenger-status `parseDialog`, screen only). No lock, no event-log line.
- messenger-status `detail:'ended'` (the tmux session no longer exists) → exit 1, reason `no-session` for `send`,
  `submit`, `key`, `approve*`, with status's hint.
- Start-up confirmation whose default ends the session (status reason `startup-dialog`): `send` says so;
  `approve` / `approve-key` refuse it (exit 7, reason `startup-dialog`); `key … --expect "<option>"` still works.
- Log `guardSource` / `guardReason` on `guard-blocked` (and `startup-dialog`).
- `list` / `discover` exit explicitly (an open backend / detector connection no longer keeps the process alive).

### Fixed (security, also released as 0.7.2)
- `approve <session> <N>` presses a numeric option as a **key** (`send-keys … N`), with no paste and no Enter.
  Before, the digit was pasted (bracketed since basic 0.3.1), which the dialog ignores, and an Enter then confirmed
  the focused option (`1. Yes`) whatever N was.
  - Without `--force`, the option line `N.` must be on the re-checked screen. Otherwise the command fails with
    exit 7, `reason: no-option`, and nothing is sent.
  - `--force` only skips the checks: the digit is still pressed, with no Enter.

### Added
- `printf '%s' "<message>" | imessenger submit <session> --text-stdin [--sha12 <12hex>] [--json]`.
  It presses Enter once, and only if the target's input box holds exactly the
  stdin text (`@ist/send-retry` 0.5.0 `submitIfBox`). It is for messages that
  `send` left in the box (exit 3). It never types, retries or waits.
  - Exit codes: 0 submitted, or queued (the busy target already has it in its
    queue, or our Enter queued it: "Queued at <s> (target busy)", stage `sent`),
    3 stuck (Enter pressed, text still there), 5 dialog open,
    **9 (new, BOX_MISMATCH)** box empty / other text / extra text,
    1 no session, bad args, unreadable box, `--sha12` mismatch.
  - `--json` prints one line on stdout:
    `{"outcome","boxState","stage","exit","reason"}`.
  - Event log: `event:"submit"`, `len`/`sha12` of the stdin text (not stored),
    `keys` `["Enter"]` or `[]`, `outcome`, `boxState`, `stage`, `dialog`. Reasons:
    `stuck`, `dialog-open`, `box-mismatch`, `unobservable`, `sha-mismatch`,
    `bad-args`, `no-session`.
  - The CLI's dialog guard (the same one `send` uses) runs before `submitIfBox`.
- **Per-target input lock**: `~/.ist/messenger/locks/<tmux session>.lock`
  (`$IST_MESSENGER_LOCK_DIR` overrides the directory). Every command that types
  into a session (send, submit, cancel, key, approve, approve-key) holds it while
  it works. Two processes can no longer both pass their checks and both press
  keys (seen 2026-10-20: a manager's `key` and smon's `key` 0.2s apart left a
  `1` in the input box).
  - Wait up to 3s (`key`/`cancel`/`approve`/`approve-key`) or 45s (`send`/`submit`);
    `IST_MESSENGER_LOCK_WAIT_MS=<ms>` overrides all (positive integer, else ignored).
    Then exit **6 (BUSY, no longer reserved)**,
    reason `lock-timeout`, nothing sent. Log field `lockWaitMs`.
  - Stale locks (dead pid, older than 120s, or unreadable for 5s) are taken over.
  - `key` / `approve*` take their start screen after the lock, once the screen
    is stable (two equal captures).
  - Real tmux test: two `key <s> 1` processes started together → exactly 1 byte
    reaches the dialog; the other waits for the lock and exits 7.
- **Leftover cleanup** for `key` / `approve*` after pressing only literal text
  (`1`, `2`, `y`, …): if the dialog had already closed and the input box holds
  exactly that text, it is deleted with BSpace and the command exits 7
  (`dialog-closed`, log `cleanup:"removed"`). Mixed with other text → left
  alone with a warning (`cleanup:"skipped-mixed"`).
- `send`: with send-retry 0.5.0, a message that went into a busy target's queue
  is `outcome:"queued"`: exit 0, "Queued at <s> (target busy)", stage `sent`,
  `delivered:true`. Before, it was misreported as stuck (exit 3) after two
  extra Enters (seen 09:45:55Z). Log field `busy` (send and submit).

### Added (security: key gate, design `docs/design/key-gate.md`)
- **Escalation gate (exit 10, `GATE_DENIED`).** `key` / `approve` / `approve-key` read smon's live state
  (`~/.ist/smon/live/<pid>.json` v1, every fresh file merged; `$SMON_LIVE_DIR` overrides the dir). On a dialog
  smon escalated (`waiting` + `escalated`), only smon and the approvers from istate global `approval-approvers`
  may press keys; everyone else gets exit 10 and nothing is sent.
  - `uncertain`: approvers, with `--expect-command`, when the on-screen command signature equals the escalation
    `sig`. `deny`: a human; an approver only with a `stableAllow` entry that matches `session` + `sig` (+ `cwd`
    if set), is not expired and not used. The entry gets `usedAt` right after the keys went out (a failed write
    is a warning, exit stays 0, `stableAllowConsumed:false`).
  - smon down (no fresh live file, or a broken one): a command dialog only by smon / approvers.
  - Missing or malformed `approval-approvers` = no approvers (only smon passes). No built-in default.
  - `Escape` alone and `cancel` are not gated. `approve` / `approve-key` are always refused on an escalated dialog.
  - The caller is identified from the process tree (smon daemon / tmux pane ancestry), never from `--from`,
    `--caller` or env. A guard against mistakes, not a security boundary (same Unix user, same tmux server).
- **`key --expect-command "<text>"`**: the dialog's command block must contain the text (whitespace and `│`
  ignored, case-sensitive). Checked on the start screen (exit 8, nothing sent) and before the confirming key,
  together with `--expect`. `--expect "Yes"` alone matched every dialog.
- **`imessenger sig "<command>" [--json]`**: prints smon-core's `targetSig` (`ts1:` + 16 hex of sha256 over the
  text with every whitespace and `│` removed), e.g. for a `stableAllow` entry. A contract test checks the copy
  against vectors generated by smon-core's `targetSig()` (`test/fixtures/targetSig.v1.json`).

### Fixed (key gate)
- **The confirming key went to a new dialog** when the dialog changed after an earlier key (`Down … Enter`).
  Now the dialog fingerprint of the start screen is checked again right before the confirming key, always:
  exit 7, `dialogConfirm: closed|changed`, the confirming key and later keys not sent.

### Changed (key gate)
- `--force` skips **only** the open-dialog detection. The start screen, the re-check, the check before the
  confirming key, `--expect`, `--expect-command` and the gate still apply (before, `--force` skipped the re-check).
- Event log: `gate`, `liveState`, `screenSig`, `escalationId`, `verdict`, `identity`, `identitySrc`,
  `paneEnvMismatch`, `expectCommand`, `expectCommandMatched`, `dialogConfirm`, `stableAllowConsumed`.

### Tests
- Real-tmux tests (`delivery.tui`, `dialogRace.tui`) run on an isolated tmux server (`-L`), never the default one.

### Fixed
- `approve` / `approve-key` / `key` could send their keys after the dialog had
  closed. The guard (detector server) takes up to about 1.5s, and if another
  approver answered in that window, `approve` typed `1` + Enter into the input
  box as a chat message (seen 2026-10-20). Now the screen is captured at the
  start and re-checked twice right before the first key. If the dialog is gone,
  the command exits 7 with reason `dialog-closed`; if a different dialog is
  open, exit 7 with `dialog-changed`. Nothing is sent in either case. A real
  tmux race test (a dialog closed or swapped right after the guard) checks that
  0 bytes reach the session; 0.7.0 sent 2 bytes and the `1` was submitted.
- `approve <s> <N>` on a numbered dialog now presses only the digit (no
  Enter). Claude Code picks on the digit alone (measured), so the Enter only hit
  the input box. Log: `enterOmitted: true`.
- New log field `dialogRecheck`: `same` / `closed` / `changed` / `skipped`.

### Changed
- `send` exit 3 (stuck): the hint now suggests `imessenger submit`, not
  `imessenger key <s> Enter --force`, which skips the dialog check.
- The `--version` output (`<name> v<x.y.z>`) is unchanged and is now fixed by
  tests (smon reads it).
- Requires `@ist/send-retry` ^0.5.0.

## 0.7.0

### Added
- Event log: every run of `send`, `cancel`, `key`, `approve` and `approve-key`
  writes exactly one JSON line (`via:"cli"`) to
  `~/.ist/logs/messenger-events/YYYY-MM-DD.jsonl`, through
  `@ist/basic-messenger` 0.3.0 `eventLog.scope`. It covers failed and refused
  runs too. Fields and the exact `ok` / `stage` rules: README "Event log".
  - `ok` ⇔ exit code 0. Reasons: `bad-args`, `no-session`, `guard-blocked`,
    `no-dialog`, `expect-mismatch`, `stuck`, `lost`, `dialog-open`,
    `error:<summary>`.
  - `cliVer`: the messenger-cli version (`ver` is basic-messenger's).
  - `send`: `stage` (`typed` / `sent` / `verified`; `verified` only when the
    input box was observed and the message left it), `attempts`, `holds`,
    `method`, `outcome`, `delivered`, `enterRetries`, `ready`, `readyWaitMs`,
    `echoSeen`, `dialog`. `key` / `approve*`: `dialog`, `expect`,
    `expectMatched`.
- `send` exit code **3 (NOT_DELIVERED)**: with `@ist/send-retry` 0.4.0 `send`
  watches the target's input box. When the message stays in the box after
  every Enter (stuck), never shows up (lost), or a dialog is open, it prints
  `Not delivered …` on stderr instead of `Sent to …` and exits 3. Before, a
  message left unsubmitted in the input box was reported as sent (the old
  screen-diff check treated visible text as delivered).
  - The text and keys that send-retry, messenger-cancel and `key` (which call
    tmux themselves) type are added to the line by the CLI.
- `--from <session>` and `--caller <name>` on every command that types into a
  session; `--kind <k>` on `send`. They only fill the log line.
  from = `--from` > `IST_MESSENGER_FROM` > tmux session.
  caller = `--caller` > `IST_MESSENGER_CALLER` > parent process guess. The
  guess looks through shell parents (`sh`/`bash`/`dash`/`zsh`, up to 3
  processes), so `execSync('imessenger approve …')` from an @ist program
  (smon-approval) records that program instead of `null`.

### Changed
- The commands no longer call `process.exit` themselves. They return an exit
  code, and the CLI exits after the log line is written.
- `cancel` passes `escapeCount: 2` explicitly (the same as the old default).
- Requires `@ist/basic-messenger` ^0.3.0 and `@ist/send-retry` ^0.4.0.

## 0.6.0

### Added
- `imessenger key <session> <key...> [--expect "<option text>"] [--force]`.
  It presses the keys the caller picked after reading the dialog. tmux key
  names (Up, Down, Enter, Escape, Tab, C-x, …; case-insensitive) are pressed as
  keys. Other tokens are typed as literal text. No Enter is added.
  - Refuses with exit 7 (NO_DIALOG) when no dialog is open, like `approve`.
    `--force` skips that check.
  - `--expect` checks the screen before the confirming key: the focused (`❯`/`›`)
    line before the first Enter, or the option line `N.` when the keys end with
    the number N and have no Enter. The screen is polled briefly after arrow
    moves. On mismatch the confirming key is not sent, and the command exits
    with the new code **8 (EXPECT_MISMATCH)**. The focused line and the choices
    are printed on stderr.
  - Background: `approve <s> 2` on Claude Code's folder-trust dialog (no
    numbers, `❯ No, exit`) ignored the `2`, and its Enter confirmed "No, exit",
    which ended the session. With `key <s> 2 --expect "Yes"` nothing is sent
    (exit 8).

### Deprecated
- `approve` and `approve-key` print a deprecation warning on stderr that
  points to `key`. Their behavior, stdout and exit codes are unchanged. They
  will be removed in a later release.
- The help text no longer says that options mean "1=Yes, 2=Yes+remember".
  Option numbers differ per dialog, so read the screen.

### Fixed
- Unknown `--options` are no longer silently swallowed. Before,
  `send <s> "msg" --no-wait` delivered `msg --no-wait`, and
  `approve <s> --no-wait` typed `--no-wait` + Enter as the "option". Every
  subcommand (send, approve, approve-key, cancel, list, discover) now accepts
  only its declared options. Anything else is a usage error: exit 1, the
  unsupported option is named on stderr, nothing is sent.
  - A bare `--` ends option parsing. Everything after it is message text (or keys).
  - `--no-wait` is intentionally not supported. `send` never waited for a reply;
    it only does a short delivery check.
  - Also stricter: `--from` without a value is an error, and extra positionals
    for `approve` (more than 2) and `approve-key` (more than 2) are errors.
- `approve` / `approve-key` no longer press keys into a session with no open
  dialog. Before, an `approve` that arrived after the dialog had closed typed
  `1` + Enter into the normal input box as a message. Both commands now ask the
  same detector `send` uses (`isSessionWaiting`: detection server, then a
  screen check) and send keys only when a permission/selection dialog is
  confirmed open.
  - New exit code **7 (NO_DIALOG)**: no open dialog was detected, or its state
    could not be determined (fail-closed). Nothing was sent.
  - New `--force` flag on both commands skips the check.
  - Both commands now exit explicitly with 0 on success. The detector
    connection would otherwise keep the process running.

### Known limitation
- The screen check only recognizes Claude Code dialogs (`❯ 1.`,
  `Esc to cancel`, …). A codex approval prompt (`› 1. Yes, proceed (y)`,
  `esc to cancel`) passes only if the detection server reports the session
  as `waiting`. Otherwise `approve-key` exits 7. Use `--force`, or extend
  `@ist/messenger-status` patterns.

## 0.5.0
- `send` refuses to type into an open dialog, with exit 5 (REJECTED_WAITING).
