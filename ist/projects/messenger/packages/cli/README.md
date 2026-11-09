# @ist/messenger-cli (`imessenger`)

A CLI that sends messages from one session to another.

## Commands

```
imessenger send <session> <message> [--skip-verify] [--kind <k>]
imessenger send <session> --file <path|-> [--skip-verify] [--kind <k>]
printf '%s' "<message>" | imessenger submit <session> --text-stdin [--sha12 <12hex>] [--json]
imessenger cancel <session>
imessenger key <session> <key...> [--expect "<option text>"] [--expect-command "<command text>"] [--force]
imessenger sig "<command>" [--json]
imessenger pending [session|pattern ...] [--json] [--full] [--exit-code]
imessenger list | discover

# deprecated (still work; print a warning on stderr)
imessenger approve <session> [option] [--force]
imessenger approve-key <session> <keys> [--named] [--enter] [--force]
```

Every command that types into a session (`send`, `submit`, `cancel`, `key`,
`approve`, `approve-key`) also takes `--from <session>` and `--caller <name>`.
These only fill the [event log](#event-log).

`imessenger --version` prints `<name> v<x.y.z>`, where `<name>` is the file name
it was started as: `cli v0.8.0` through the usage shim (which runs
`dist/cli.js`), `imessenger v0.8.0` through the npm bin link. This format is
fixed by tests (smon reads it to decide whether `submit` exists: ≥ 0.8.0).

## Submitting a message left in the input box: `submit`

```
printf '%s' "<message>" | imessenger submit <session> --text-stdin [--sha12 <12hex>] [--json]
```

For a message that `send` typed but could not get submitted (`send` exit 3,
stuck). `submit` presses Enter **only if the input box holds exactly that
message**, once, and reports whether it was accepted. It never types text, never
retries and never waits (retry timing is the caller's job, e.g. smon).

1. The CLI's dialog guard (same as `send`), then `@ist/send-retry` ≥ 0.5
   `submitIfBox`: a dialog on screen → nothing pressed (exit 5).
2. The input box cannot be read (not Claude Code / codex) → nothing pressed (exit 1).
3. The box must hold exactly the stdin text: the same probes `send` uses, and
   nothing else (line wrapping and spaces normalized; a `[Pasted text #n +N lines]`
   placeholder must be the only content). Empty / other text / our text plus
   something a human added → nothing pressed (exit 9). The check passes twice
   more right before Enter (about 50ms apart).
4. Enter once, then the same observation as `send` (no re-Enter): accepted →
   exit 0, still in the box → exit 3.

- `--text-stdin` is required; the original message is read from stdin (the
  screen alone cannot identify it: long lines wrap and big pastes show as a
  placeholder). It is never stored; the log keeps only `len` / `sha12`.
- `--sha12 <12hex>`: refuse (exit 1, reason `sha-mismatch`) unless the stdin text
  has this sha12 (the event log's `sha12` of the original `send`).
- `--json`: stdout is exactly one JSON line
  `{"outcome","boxState","stage","exit","reason"}` (`null` where not known, e.g.
  `{"outcome":null,…,"exit":1,"reason":"bad-args"}`). Human messages go to stderr.
  Without `--json`, success prints `Submitted to <session>`.

| Exit | outcome | Meaning |
|---|---|---|
| 0 | `submitted` | Enter pressed and accepted (`stage:"verified"`) |
| 0 | `queued` | The target is busy and the message is in its queue: already there (no Enter), or queued by our Enter (`stage:"sent"`). Prints `Queued at <s> (target busy)` |
| 3 | `stuck` | Enter pressed, the text is still in the box (`stage:"typed"`) |
| 5 | `dialog` | A dialog is open; nothing pressed |
| 9 | `mismatch` | Box is `empty`, holds `other` text, or our text plus `extra`; nothing pressed |
| 1 | `unobservable` / — | Input box unreadable, no session, bad args, `sha-mismatch`, error |

Known limit: tmux cannot make the last check and the Enter atomic. A dialog or a
keystroke arriving in the few ms between them is not caught (the double re-check
keeps the window small).

## Answering a dialog: `key`

Read the dialog text first (the escalation or the screen), then choose the keys
yourself. Option numbers and meanings differ from dialog to dialog. Some menus
have no numbers and move only with Up/Down. For anything that is not a simple
pick, cancel and answer in words: `imessenger cancel <s>`, then
`imessenger send <s> "..."`.

```
imessenger key worker 2 --expect "Yes"                     # Claude Code: digit picks option 2
imessenger key worker Down Enter --expect "Yes, I trust"   # menu without numbers
imessenger key codex-worker y                              # codex: 'y', no Enter
imessenger key worker Escape                               # close the dialog
```

- Keys are sent in order, and no Enter is added.
- A tmux key name (Up, Down, Left, Right, Enter, Escape, Tab, BTab, BSpace,
  Space, Home, End, PageUp, PageDown, Delete, F1–F12, `C-x`, `M-x`, `S-x`) is
  pressed as a key. Names match case-insensitively. Any other token is typed as
  literal text (`tmux send-keys -l`).
- `--expect "<text>"` checks the screen right before the confirming key. The
  match is a case-insensitive substring with whitespace collapsed:
  - If the keys include Enter, the focused line (`❯` / `›`) is checked before the
    first Enter.
  - If there is no Enter and the last key is a number N, the option line `N.` is
    checked before N is typed. Claude Code confirms a digit immediately.
  - Otherwise the focused line is checked before the last key.

  The screen is polled for up to about 1.5s so an arrow move can redraw. If the
  text does not appear, the confirming key and every key after it are **not**
  sent. The command exits 8, and stderr shows the focused line and the choices.
  Keys before that point (e.g. `Down`) have already been sent.
- `--expect-command "<text>"` (0.8.0) checks the dialog's **command block** (the
  command between the dashed rules, not the description above it). `--expect "Yes"`
  alone matches every dialog; this names what is approved. Every whitespace
  character and `│` is ignored on both sides (screen wrapping does not matter),
  case-sensitive. A dialog without a command frame does not match. It is checked
  on the start screen (mismatch: exit 8, **nothing** sent) and again right before
  the confirming key, on the same capture as `--expect` (both must match).
- Right before the confirming key the dialog must still be the one on the start
  screen (same fingerprint), with or without `--expect`. If it closed or another
  dialog opened (e.g. after `Down`), the confirming key and later keys are not
  sent: exit 7, `dialog-closed` / `dialog-changed`.
- `key` refuses with exit 7 when no dialog is open, like `approve`. `--force`
  skips **only** that check (0.8.0): the re-check, `--expect`, `--expect-command`
  and the escalation gate still apply.

```
imessenger key worker 1 --expect "Yes" --expect-command "glpkg publish beta"
```

## Escalation gate (0.8.0)

When smon escalated the dialog, only smon and the approvers may press keys in it.
Everyone else gets **exit 10** and nothing is sent. Design:
[docs/design/key-gate.md](docs/design/key-gate.md).

- smon state: `~/.ist/smon/live/<pid>.json` (contract v1, `$SMON_LIVE_DIR`
  overrides the dir). Every fresh file is merged; a file whose pid is dead or
  whose `lastUpdated` is older than 30s is ignored. The target is gated when it
  is `state:"waiting"`, `waitingStatus:"escalated"`.
- Approvers: istate global durable key `approval-approvers`
  (`{"approvers":["foreman-1"],"stableAllow":[…]}`), read with `istate get`.
  No built-in default: a missing or malformed key means no approvers (only smon
  passes).
- `verdict:"uncertain"`: approvers may answer, with `--expect-command`, when the
  on-screen command's signature equals the escalation's `sig`.
- `verdict:"deny"`: for a human. An approver may answer only when a
  `stableAllow` entry matches exactly: `session` (the target), `sig`, `cwd` if
  the entry has one (the live escalation must carry the same `cwd`), `expiresAt`
  in the future, no `usedAt`. Right after the keys went out the entry gets
  `usedAt` (istate global write). If that write fails, the command still exits 0,
  prints a warning and logs `stableAllowConsumed:false`.
- smon down (no fresh live file, or a broken one): a **command** dialog is
  answered only by smon or an approver (with `--expect-command`).
- Not gated: `Escape` alone (reject/close), `cancel`.
- `approve` / `approve-key` are always refused on an escalated dialog.
- The command signature (`sig`) is smon-core's `targetSig`:
  `"ts1:" + sha256(command with every whitespace and "│" removed)` → first 16 hex.
  `imessenger sig "<command>"` prints it (`--json`: `{"sig","normalized"}`), e.g.
  to fill a `stableAllow` entry. If only the tail of a long command is visible
  (the top of its frame scrolled off), there is no signature: approvers are
  refused too.
- The caller is identified from the process tree: the nearest ancestor that is
  the smon daemon (`node …/@ist/smon-cli/…`) is smon; the nearest ancestor that
  is a tmux pane's process gives the session. `--from`, `--caller`,
  `$IST_MESSENGER_*` and `$TMUX_PANE` are not used for the decision (anyone can
  set them; a `$TMUX_PANE` that disagrees is logged as `paneEnvMismatch`).

This guards against mistakes and leaves an audit trail. It is **not** a security
boundary: every session runs as the same Unix user on the same tmux server, and
raw `tmux send-keys` bypasses it. smon's own `deterministicGate` (escalating
`imessenger key/approve` calls aimed at a session with an escalated dialog) is the
second layer.

**Known limitation (Windows).** Caller identification is Linux-only (`/proc`
ancestry and `tmux list-panes`). On Windows every caller, smon included, is
`unknown`, so on a command dialog that smon escalated, or any command dialog
while smon is down (no fresh live file), `key` / `approve*` exit 10 for
everyone; `--force` does not skip it. `Escape` alone, dialogs that were not
escalated (smon running), and non-command dialogs work as on Linux. This is the
current fail-closed behavior, pinned by tests; the Windows policy is still open.

## Options are strict

Each command accepts only the options listed above. Any other `--xxx` token
(e.g. `--no-wait`) is a usage error: exit 1, with the unsupported option named
on stderr, and **nothing is sent**. Before this, unknown options were silently
joined into the message.

To send text that starts with `--`, put it after a bare `--`. Everything after
`--` is message text (or keys, for `key` / `approve-key`), including words that look like
options. Options must therefore come **before** `--`:

```
imessenger send worker --skip-verify -- "--dry-run is the flag to use"
```

`send` does not wait for a reply. Delivery is handled by `@ist/send-retry` ≥ 0.5
(fail-fast, owner decision 2026-10-20): one look at the input box, paste, wait up
to 1.5s for it to show in the box, press Enter **once**, then watch the box for
up to 3s (worst case about 5s). A session younger than 10s gets a bounded wait
(≤15s) for its input box. Enter is not pressed again: a message still in the box
is reported as stuck (exit 3) and [`submit`](#submitting-a-message-left-in-the-input-box-submit)
finishes it. The CLI kind (claude / codex / other) comes from the session's sesh
config `cli` field when set (`~/.ist/sesh/configs/<name>.json`, log `targetCli`),
otherwise send-retry detects it from the screen.

Long messages: `imessenger send <s> --file <path>` or `--file -` (stdin) instead
of the command-line text (Windows limits a command line to about 8KB). Trailing
line breaks are dropped; an empty file is refused (exit 1).

Not sent at all (exit 3, `reason:"not-ready"`, nothing typed): the session has no
input box yet. Other text already in the box (a human draft — `boxState`
`other`/`extra`) is **not** a refusal since 0.8.2 (send-retry 0.5.2): the message is
pasted onto it and one Enter submits both together.

- The message left the box → `Sent to <s>`, exit 0.
- The target is busy (a turn is running) and the message went into its queue
  (`ctrl+x ctrl+s to send now`) → `Queued at <s> (target busy)`, exit 0. It is
  delivered, not yet run. Once the target is seen busy after the Enter, Enter is
  not pressed again (send-retry ≥ 0.5).
- It stayed in the box after the Enter (**stuck**), never appeared there
  (**lost**, no Enter pressed), or a dialog was open (nothing typed) →
  `Not delivered …` on stderr, **exit 3**. For stuck, use
  [`submit`](#submitting-a-message-left-in-the-input-box-submit), which presses
  Enter only if the box still holds exactly that message. (Not
  `key <s> Enter --force`: `--force` skips the dialog check.)
- The input box cannot be read (a CLI other than Claude Code / codex, or an
  unknown layout) → the old screen-diff check is used, delivery is **not**
  confirmed, `Sent to <s>`, exit 0. Same for `--skip-verify` (no check after Enter).

`key … Enter` presses Enter directly (`tmux send-keys`) and does not run this
delivery check.

## Open dialogs at a glance: `pending`

`imessenger pending` lists the dialogs open in the sessions (default: every
`ist--` session; give names or patterns with `*` to narrow it). Read-only: screen
only (messenger-status `parseDialog`, the detection server is not asked), no lock,
no event-log line, no keys.

```
msg-mgr  command  fp=3fa9c2d1e0b4
  Bash command
  │ glpkg publish --dry-run
  Do you want to proceed?
  ❯ 1. Yes
    2. No
1 pending / 52 scanned
```

`--json` prints `{"pending":[{session,tmuxSession,dialog}],"scanned","unreadable"}`
(`dialog` = status `DialogInfo`). `--full` shows the whole command (default: 2
lines). Exit codes: 0 done, 1 usage error, 2 could not tell (every scanned
session unreadable; with `--exit-code` also when nothing is pending but some
sessions were unreadable), 3 something pending (`--exit-code` only). Unreadable
sessions are named on stderr. A start-up menu whose
default ends the session is marked `ENTER ENDS THE SESSION`.

## Dialog guards

Both guards use the same detector (`isSessionWaiting` from `@ist/messenger-status`):
the detection server first, then a check of the live pane screen.

| Command | Proceeds when | Otherwise |
|---|---|---|
| `send` | **no** dialog is open | exit 5, nothing typed |
| `key`, `approve`, `approve-key` | a dialog **is** open | exit 7, no keys sent |

- The session no longer exists (status `detail:'ended'`): every command exits 1,
  reason `no-session`, nothing sent.
- A start-up confirmation whose focused default ends the session (status reason
  `startup-dialog`, e.g. a folder-trust menu focused on "No, exit"): `send` exits 5
  with a message saying so; `approve` / `approve-key` exit 7 (reason
  `startup-dialog`). Use `key <s> Down Enter --expect "<option>"` after reading it.

The dialog-open guard fails closed. If the detector errors or the state is unknown,
the command refuses. `--force` skips it. Use it only when you know
the dialog is open but cannot be detected, for example a codex prompt that the
detection server does not report. The screen patterns only recognize Claude Code
dialogs.

### Input lock per target (all commands that type)

Two processes (e.g. a manager's `key` and smon's `key`) can both pass their dialog
checks within ~0.2s and both press keys; one keystroke then lands in the input box.
So every command that types into a session (`send`, `submit`, `cancel`, `key`,
`approve`, `approve-key`) holds a per-target lock while it works:

```
~/.ist/messenger/locks/<tmux session>.lock     ($IST_MESSENGER_LOCK_DIR overrides the directory)
{"pid":<holder pid>,"cmd":"<command>","ts":<ms since epoch>}
```

- Taken after the target is resolved (create with O_EXCL), released when the command ends
  (only by its holder). Characters other than `A-Za-z0-9._-` in the session name become `_`.
- Busy: wait up to 3s for `key`, `cancel`, `approve`, `approve-key`, and 45s for
  `send` and `submit` (they hold the lock while they watch delivery, so waiting
  behind them takes longer). Then exit **6** (BUSY), reason `lock-timeout`, nothing
  sent. The wait is logged as `lockWaitMs`.
- `IST_MESSENGER_LOCK_WAIT_MS=<ms>` sets the wait for **every** command (a positive
  integer; any other value is ignored and the defaults apply).
- Stale locks are taken over: the holder pid is gone, the lock is older than 120s, or
  the file is still unreadable after 5s (a crash while writing it).
- Other programs that type into sessions through the library (not this CLI) do
  not take this lock yet.

`key`, `approve` and `approve-key` take their start screen after the lock, once two
captures in a row are equal (at most 10 captures, 100ms apart): the previous
holder's keys may still be redrawing the screen.

### Re-check right before the keys (`key`, `approve`, `approve-key`)

The guard can take about 1.5s (detection server). In that time the dialog may
close (someone else answered it), and the keys would then land in the input box
as a chat message (`1` + Enter), or a **different** dialog may open. So:

1. The screen is captured when the command starts, before the guard.
2. Right before the first key, it is captured twice more (about 50ms apart).
   Each capture must still show a dialog, and the same one: same fingerprint of
   the dialog block (the lines from the rule above the question down to the
   question, plus the option texts; the `❯` cursor is ignored).
3. Otherwise nothing is pressed: exit 7 with reason `dialog-closed` (no dialog
   any more, or the capture failed) or `dialog-changed` (another dialog).

If the start screen shows no dialog the screen patterns recognize (e.g. a codex
prompt the server reports as waiting), the re-check is skipped
(`dialogRecheck:"skipped"`) and the guard decides alone. `--force` skips the
guard only; the start screen and the re-check run as well (0.8.0).
A few ms between the last capture and the key remain unprotected (tmux cannot
make them atomic).

**`approve <s> <N>` on a numbered dialog presses only the digit.** When the
re-checked screen has an option line `N.`, the digit is typed without Enter
(Claude Code picks on the digit; measured 2026-10-20). The old trailing Enter
went to the input box. Otherwise (no option line `N.`, non-numeric option,
`--force`) `approve` sends option + Enter as before. `approve-key` and `key`
send exactly the keys given.

**Leftover cleanup.** When only literal text was pressed (`approve` digit only,
`key` with only literal tokens such as `2`, `approve-key` without `--named` /
`--enter`) and no `--force`: about 300ms later the screen is read again. If no
dialog is open and the input box holds **exactly** the pressed text (the dialog
closed just before the key arrived), it is deleted with BSpace × its length and the
command exits 7, reason `dialog-closed`, log `cleanup:"removed"`. If the box holds
the text together with other text (a human typing), it is left alone with a
warning (`cleanup:"skipped-mixed"`, exit unchanged). Otherwise `cleanup:"none"`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Error (usage, session not found, send failure) |
| 3 | NOT_DELIVERED: `send` typed but the message was not delivered (stuck in the input box, lost, or a dialog was open) |
| 5 | REJECTED_WAITING: `send` target has an open dialog |
| 6 | BUSY: another imessenger command held the target's input lock past the wait (3s; `send`/`submit` 45s; `IST_MESSENGER_LOCK_WAIT_MS` overrides); nothing sent |
| 7 | NO_DIALOG: `key` / `approve` / `approve-key` found no open dialog (or could not tell) |
| 8 | EXPECT_MISMATCH: `key --expect` text not on the focused/option line, or `--expect-command` text not in the command block; the confirming key was not sent |
| 9 | BOX_MISMATCH: `submit` found the input box empty, holding other text, or our text plus more; Enter not pressed |
| 10 | GATE_DENIED: the dialog was escalated by smon (or smon is down and it is a command dialog) and the caller may not answer it; nothing sent |

`submit` also uses 3 (Enter pressed, text still in the box) and 5 (dialog open,
nothing pressed); see [submit](#submitting-a-message-left-in-the-input-box-submit).

## Event log

Each run of `send`, `submit`, `cancel`, `key`, `approve` or `approve-key` writes **exactly one**
JSON line to `~/.ist/logs/messenger-events/YYYY-MM-DD.jsonl` (UTC), with `via:"cli"`
and `event` = the command name. This includes runs that fail or are refused
(usage error, unknown session, guard). `list`, `discover`, `help` and `version`
write nothing.

The file location, the common fields (`ts`, `to`, `len`, `sha12`, `keys`, `tag`,
`durMs`, `pid`, …), retention and environment variables are defined by
`@ist/basic-messenger` ≥ 0.3.0: see its README, section
[Event log format](../basic/README.md#event-log-format). The tmux calls the CLI
makes are folded into its one line (no separate `via:"lib"` lines). Logging
never changes what a command does. `IST_MESSENGER_EVENTLOG=0` turns it off.

### Fields the CLI fills

| Field | Commands | Value |
|---|---|---|
| `ok` | all | `true` ⇔ the command's exit code is `0`. Nothing else decides it |
| `reason` | all, when `ok:false` | `bad-args` (usage error, exit 1) · `no-session` (target not found, exit 1) · `guard-blocked` (`send` target has an open dialog, exit 5) · `no-dialog` (`key`/`approve`/`approve-key` found no open dialog or could not tell, exit 7) · `dialog-closed` / `dialog-changed` (`key`/`approve`/`approve-key`: the re-check right before the keys found the dialog gone / a different one, exit 7, nothing sent) · `expect-mismatch` (`key --expect`, exit 8) · `stuck` (`send`: message still in the input box after every Enter, exit 3) · `lost` (`send`: message never appeared in the input box, or left it without showing in the session, exit 3) · `dialog-open` (`send`: send-retry found a dialog open, nothing typed, exit 3; `submit`: a dialog is open, nothing pressed, exit 5) · `stuck` also for `submit` (exit 3) · `box-mismatch` (`submit`: box empty / other / extra, exit 9) · `unobservable` (`submit`: input box unreadable, exit 1) · `sha-mismatch` (`submit --sha12` differs from the stdin text, exit 1) · `lock-timeout` (the target's input lock stayed busy, exit 6, nothing sent) · `error:<code>: <first line of message>` (any other failure, exit 1; ≤200 chars) |
| `from`, `fromSrc` | all | `--from` → `fromSrc:"flag"`. Otherwise `IST_MESSENGER_FROM` (`env`), then the current tmux session (`tmux`), else `null` |
| `caller`, `callerSrc` | all | `--caller` → `callerSrc:"flag"`. Otherwise `IST_MESSENGER_CALLER` (`env`), then the parent process guess (`parent`), else `null`. The CLI never names itself as the caller. Parent guess: `'<pkg>@<ver>'` from the first `node_modules/@ist/<pkg>/` arg in `/proc/<ppid>/cmdline`; if nothing matches and that process is a shell (`/proc/<pid>/comm` = `sh`, `bash`, `dash` or `zsh`, e.g. `execSync('imessenger approve …')` runs via `/bin/sh -c`), the same check runs on its parent. At most 3 processes are checked (parent, grandparent, great-grandparent) |
| `cliVer` | all | `@ist/messenger-cli` version. (`ver` is the `@ist/basic-messenger` version) |
| `to` | all | The target as typed, without a known tmux prefix (`ist--`, `logsession-`; stripped by the lib). For a usage error: the first positional argument, or `null` |
| `toTmux` | all | The tmux session name (resolved by the CLI, or the typed name with its prefix), when it differs from `to` |
| `fromTmux` | all | Set by the lib when `from` had a prefix stripped (e.g. `--from ist--mgr` → `from:"mgr"`, `fromTmux:"ist--mgr"`) |
| `kind` | `send` | `--kind <k>` (then no auto `tag`) |
| `outcome` | `submit` | `submitted` · `queued` · `stuck` · `mismatch` · `dialog` · `unobservable` (absent if the run stopped before the check: bad args, no session, CLI dialog guard) |
| `boxState` | `submit` | `ours` · `empty` · `other` · `extra` · `queued`, when the box was read |
| `stage` (`submit`) | `submit` | `verified` (submitted) · `sent` (queued) · `typed` (stuck); absent otherwise |
| `busy` | `send`, `submit` (send-retry ≥ 0.5) | The target was busy (turn running) while watching after the Enter |
| `lockWaitMs` | all that type, once the target is resolved | ms spent waiting for the per-target input lock (also on `lock-timeout`) |
| `cleanup` | `key`, `approve`, `approve-key` after pressing literal text | `removed` · `skipped-mixed` · `none` (see [leftover cleanup](#re-check-right-before-the-keys-key-approve-approve-key)) |
| `stage` | `send`, once typing started | `verified`: **only** when the input box was observed (`method:"observed"`) and the message left it (`outcome:"submitted"`). `sent`: Enter pressed, delivery not confirmed as run: `outcome:"queued"` (in the busy target's queue), `method:"legacy"` (even when the old screen diff says "verified"), `method:"none"` (`--skip-verify`), observed `outcome:"unknown"`, or `lost` after Enter. `typed`: pasted but not submitted: `stuck`, or never shown in the box (no Enter). Absent when nothing was typed (refused, not found, usage error, `dialog-open`) or when an error stopped the send part-way. (`submitted` from 0.7.0 drafts is no longer written) |
| `attempts` | `send` (always) | send-retry's `attempts` as is: `method` observed / none → Enters pressed (`1 + enterRetries`; `0` if no Enter); legacy → screen-diff captures (Enter is pressed once). `0` when nothing was typed |
| `holds` | `send` (always) | Times `send` was held back by the CLI. Always `0`: a target with an open dialog is refused (exit 5). The readiness wait before pasting is in `ready` / `readyWaitMs` |
| `method` | `send`, after send-retry ran | `observed` (input box read: Claude Code / codex) · `legacy` (old screen diff; not proof of delivery) · `none` (`--skip-verify`) |
| `outcome` | `send`, after send-retry ran | `submitted` · `queued` · `stuck` · `lost` · `unknown` |
| `delivered` | `send`, after send-retry ran | `true` submitted / queued · `false` stuck / lost / dialog-open (exit 3) · `null` not known (legacy, `--skip-verify`, unobservable) |
| `enterRetries` | `send`, after send-retry ran | Extra Enters pressed because the message was still in the box |
| `ready`, `readyWaitMs` | `send`, after send-retry ran | `ready`: always `null` since send-retry 0.5 (kept for the schema). `readyWaitMs`: young-session wait before pasting (ms) or `null` |
| `boxState`, `reusedBox` | `send` (send-retry ≥ 0.5) | What the input box held before pasting (`ours` / `empty` / `other` / `extra`); `reusedBox:true` when it already held exactly our text (not pasted again, one Enter) |
| `targetCli` | `send`, `submit` | The session's sesh config `cli` mapped to `claude` / `codex` / `other`, passed to send-retry. Absent when the config has none |
| `guardSource`, `guardReason` | `send` (`guard-blocked`), `approve*` (`startup-dialog`) | messenger-status `source` / `reason` of the refusal |
| `echoSeen` | `send`, after send-retry ran | The message was seen in the input box before Enter (`null` for legacy) |
| `repasteCount` | `send`, when > 0 | Re-pastes because the first paste never showed (each counts in `len`) |
| `dialog` | `send`, `submit`, `key`, `approve`, `approve-key` | Dialog state at run time, from the same guard that decides exit 5/7: `true` open, `false` not detected, `null` not checked (`--force`) or the detector threw. Absent if the command stopped before the guard (usage error, not found) |
| `dialogRecheck` | `key`, `approve`, `approve-key` (guard passed or skipped by `--force`) | `same` · `closed` · `changed` · `skipped` (start screen had no recognizable dialog) |
| `enterOmitted` | `approve` | `true` when only the digit was pressed (numbered dialog) |
| `expect` | `key --expect` | The `--expect` text |
| `expectMatched` | `key --expect` | `true` matched (the confirming key was sent), `false` mismatch (exit 8). Absent if the run stopped before the check |
| `alreadySent` | `key` stopped before the confirming key (exit 7 / 8) | Keys that went out before the stop (e.g. `["Down"]`). They are never undone: an undo key could be another choice |
| `expectCommand`, `expectCommandMatched` | `key --expect-command` | The text; `true` matched, `false` mismatch (exit 8, reason `expect-command-mismatch`) |
| `dialogConfirm` | `key` | `closed` / `changed`: the dialog changed between the start screen and the confirming key (exit 7) |
| `gate` | `key`, `approve`, `approve-key` | `off` (not gated: Escape only, or smon down and no command dialog) · `not-escalated` · `smon` · `approver` · `stable-allow` · `refused` (exit 10; `reason`: `gate-not-approver`, `gate-deny-human-only`, `gate-sig-mismatch`, `gate-needs-expect-command`, `gate-no-live`, `gate-deprecated-command`) |
| `liveState` | same | smon live state: `fresh` · `none` · `unreadable` |
| `screenSig`, `escalationId`, `verdict` | same, when known | targetSig of the on-screen command; smon's escalation id and verdict |
| `identity`, `identitySrc`, `paneEnvMismatch` | same, when the gate needed them | Caller session (or `smon`) and how it was found (`pane` / `smon-process`); `$TMUX_PANE`'s session when it differs |
| `stableAllowConsumed`, `stableAllowError` | `key` via a stableAllow entry | Whether `usedAt` was written |
| `keys`, `len`, `sha12` | all | What actually reached tmux. `send`: the text once per paste, and one `"Enter"` per Enter pressed (none for dialog-open / never shown). `submit`: `len`/`sha12` of the stdin text (checked, **not** typed), `keys` `["Enter"]` when Enter was pressed, otherwise `[]` (present from the moment stdin was read). `cancel`: one `"Escape"` per Escape that went out (normally 2). `key`: key names in `keys`, literal tokens (e.g. `2`, `y`) as text (`len`/`sha12`), only up to the point where the run stopped |

**Delivery:** a `send` observed as not delivered is `ok:false` (exit 3, reason
`stuck` / `lost` / `dialog-open`). A `send` whose delivery could not be checked
(legacy, `--skip-verify`) is still `ok:true` (exit 0) with `stage:"sent"`. To find
every send not confirmed as delivered, use `stage != "verified"`.

**Limit of `dialog:false`:** `@ist/messenger-status` reports a pane it cannot
capture as "not waiting", so `false` can also mean "could not tell". (For `key`/
`approve*` the command still refuses with exit 7 in that case.)
