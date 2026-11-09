---
description: smon watch usage, options, waiting-state triage (smon status), strategy guide, and best practices
when: When using smon to monitor sessions
---

# smon - Session Monitor Usage

> SSOT = `smon --help` and `smon <command> --help` (`watch`, `status`, `pass`, `config`,
> `prompts`, `gatekeeper`). This prompt reflects **smon 0.8.7**. If your
> `smon --version` is different, go by `--help`.

## Recommended invocation

```bash
# Manager <mgr> watching all of its workers, daemonized, bot on ambiguous cases,
# stall backstop on:
smon watch "<mgr>-*" -n <mgr> -d -s gate-then-bot --stall-threshold 180
```

## Is a waiting worker mine to handle? (`smon status`)

Before you answer a worker's prompt yourself, check whether smon is already on it:

```bash
smon status -n <manager>          # only this manager's daemons + its unwatched sessions
smon status -n <manager> --json   # same, machine-readable (read-only)
```

Each daemon block has a `Live:` line followed by one line per session
(`working` | `idle` | `stopped` | `waiting:<status>`):

| What you see | Meaning | What to do |
|--------------|---------|------------|
| `waiting:judging` | smon's bot (sbot, Tier B) is judging this prompt | **Leave it alone.** Typing into it races the bot |
| `waiting:escalated` | smon has stopped handling it and handed it to the manager (shows `reason:`, `file:`) | **A human/manager handles it** |
| `waiting:pending` | Not handled yet. Normally moves to judging/escalated/approved within seconds | If it stays pending for a long time, look at it (`smon prompt <s>`) |
| `=== Unwatched sessions ===` section | Running sessions of this manager that **no live smon daemon lists** | A session marked `⚠️ WAITING` there has a prompt **nobody will answer** → handle it (or start a watch on it) |
| `Live: STALE — <reason>` | A daemon entry exists but its live file isn't updated (pid dead, or no update for over 30 s) | The per-session values under it are only "last known". Restart that daemon |
| `Live: none` | Daemon started with an older smon-core (no live file) or still starting | Restart it with the current smon to get per-session status |

**Rule: only step in on `waiting:escalated`, or on a `⚠️ WAITING` session in the Unwatched section.**

`--json` fields: `instances[].live.{fresh,staleReason,sessions[]}`, where each session has
`state`, `waitingStatus` (`judging` | `escalated` | `pending` | null) and `roles`
(`primary` / `self-watch` / `approve`). `unwatched[]` has `{session, manager, waiting, screen}`.

Long judgments: when an sbot judgment runs longer than `--long-judgment-notice` (default
5 min), the manager gets **one** info notice. This is not an escalation, and the
session stays `waiting:judging`.

## Basic Commands

```bash
smon watch worker-name -n manager-name             # single session
smon watch "worker-*" -n manager-name              # pattern (* wildcard)
smon watch "worker-*" -n manager-name -d           # daemon (background)
smon watch worker-name -n manager-name -v          # verbose
smon watch "worker-*" -n manager-name --dry-run    # show what would be done, don't act
smon watch "worker-*" -n mgr -d --notify-only      # report only, never send keys
smon watch --self-watch -n <mgr> -d                # manager with no workers: watch itself
```

## `smon watch` options (full list, 0.8.7)

| Option | Meaning | Default |
|--------|---------|---------|
| `-n, --notify <session>` | Manager session to notify | auto from `IST_SESSION` |
| `-i, --interval <ms>` | Polling interval, **milliseconds** | `1500` |
| `-v, --verbose` | Verbose output | off |
| `--dry-run` | Show what would be done without acting | off |
| `-d, --daemon` | Run in background | off |
| `-s, --strategy <type>` | `gate-only` \| `gate-then-bot` (**recommended**) \| `bot-first` \| `notify-only`. Aliases: `deterministic`→gate-only, `session`/`bot`→gate-then-bot | config `strategy` |
| `--notify-only` | Never send keys to watched sessions. Every waiting prompt is only reported (with the verdict it would have given) | off |
| `--role <role>` | `both` (approve + notify) \| `approve` (approval key only on a deterministic rule match; otherwise nothing) \| `notify` (= `--notify-only`) | `both` |
| `--self-watch` / `--no-self-watch` | Also watch the notify target (manager). See "Self-watch" below | off |
| `--profile <name>` | Profile for the Tier B bot session | `sbot` |
| `--approver-prompt <text>` | Inline custom judging prompt for the bot (temp profile). Takes precedence over `--approver-profile-file` and `--profile` | – |
| `--approver-profile-file <path>` | Custom approver profile `.md` for the bot. Takes precedence over `--profile` | – |
| `--approver-cli <type>` | Bot CLI: `claude`\|`codex`\|`cursor`\|`gemini` | config `approverCli`, else isesh default |
| `--timeout <ms>` | Bot decision timeout | `40000` |
| `--allow <patterns...>` | Extra Tier D regex rules, merged with legacy `~/.ist/smon/allow-patterns.json` (prefer `smon pass add`) | – |
| `--circuit-threshold <n>` | Auto-approvals within the window before the circuit trips OPEN | `3` |
| `--circuit-window <ms>` | Circuit breaker sliding window | `30000` |
| `--circuit-cooldown <ms>` | OPEN cooldown before auto-approval resumes | `300000` (5 min) |
| `--no-require-visible-menu` | Allow auto-approval even when no menu is visible | menu required |
| `--stall-threshold <seconds>` | Stall backstop (notify only). `0` = off | `0` (suggested `180`) |
| `--prompt-capture` / `--no-prompt-capture` | Force question-screen capture on/off for this daemon (`~/.ist/smon/prompts/`) | config `promptCapture.enabled` (on) |
| `--no-notify-idle` | Disable "Ready for input" settled-idle notifications | idle notify **on** |
| `--server <url>` | Detection server URL or alias (`local`, `remote`) | config / connection-config |
| `--allow-expired-token` | Start even if the IST session token has expired (default: refuse with exit 1) | off |
| `--long-judgment-notice <ms>` | One info notice per prompt once an sbot judgment runs this long. `0` = off | config, else `300000` |
| `--escalation-detail <mode>` | Screen sent with escalations: `line` \| `prompt` \| `full` \| `tail:N` | config, else `prompt` |

`--approver-*`, `--profile` and `--timeout` are **ignored under gate-only** (no bot runs).

## Choosing a strategy

| Strategy | What happens on a permission prompt | Use when |
|----------|-------------------------------------|----------|
| `gate-only` (= `deterministic`) | Tier D only (built-in safety + passbook). No match → escalate to you | Few workers, you want to see every non-trivial command, or no bot CLI is available |
| `gate-then-bot` (= `session`) **recommended** | Tier D first. No match → Tier B bot judges. Bot unsure → escalate | **Many workers / lots of repetitive commands** (builds, tests, package ops). Far fewer manager interruptions |
| `bot-first` | Bot judges every request (denylist still blocks first) | Rarely. Only when the rules are too narrow and you trust the bot profile |
| `notify-only` | No keys are sent at all; everything is reported | Observing only, or sensitive sessions |

Save the choice so you don't need `-s` every time:

```bash
smon config set strategy gate-then-bot
smon config list          # shows every key and its value
```

Resolution order: `-s` flag > `~/.ist/smon/config.json` > built-in default `deterministic`
(= gate-only). `smon status --json` shows a daemon's `strategy` and `strategySource`. Config is read
when a daemon **starts**, so restart running daemons after changing it.

### Teaching the bot your context (`--approver-prompt` / `--approver-profile-file`)

```bash
smon watch "<mgr>-*" -n <mgr> -d -s gate-then-bot \
  --approver-prompt "Commands executed inside the docker container 'dev-box' (docker exec dev-box ...) are allowed. Never approve anything touching the host's ~/.ssh."

smon watch "<mgr>-*" -n <mgr> -d -s gate-then-bot --approver-profile-file ./approver-policy.md
```

Precedence: `--approver-prompt` > `--approver-profile-file` > `--profile`.
Built-in blocks and passbook `block`/`hold` entries are applied before the bot, and a
prompt cannot undo them (see `smon-approval`).

## Notify-only (no keys)

- Per daemon: `--notify-only` or `-s notify-only` or `--role notify`.
- Per session (honored by **any** watch daemon): `istate set smon.notifyOnly true --session <s>`.
- Precedence: flag > session marker > config `notifyOnly` > off. A corrupt marker file
  fails closed (treated as notify-only).
- Only keys sent by smon are blocked. A direct `imessenger send` from another
  agent or person still types into the session.

## Self-watch (manager guard)

`--self-watch` (opt in; off by default) makes the daemon also watch the **manager itself**
(the `-n` target). Only one daemon per manager does this (lock). It applies while the
daemon watches at least one notifying session, or with no other session given
(`smon watch --self-watch -n <mgr>`, for a manager without workers).

- It follows the daemon's `--strategy` (rules, then the bot under gate-then-bot/bot-first).
- Nothing is notified for the manager. Undecided prompts stay on its screen.
- **Manager guard:** `imessenger approve <S> N` with N ≥ 2 and `tmux send-keys` are
  never auto-approved on the manager. Other `imessenger` / `isesh` commands are judged
  normally.
- `smon status` shows `Self-watch: <mgr> — active` (this daemon holds the lock), `— standby`
  (another daemon holds it, or it is retrying), or `off`.

## Circuit breaker (burst guard)

By default, **3 auto-approvals within 30 s trip the circuit OPEN**. Auto-approval then
pauses for **5 min** and prompts go to you. This protects against a runaway loop, but it
also trips during normal bursts (many workers running tests or builds at once). For
burst-heavy work, loosen it:

```bash
smon watch "<mgr>-*" -n <mgr> -d -s gate-then-bot \
  --circuit-threshold 10 --circuit-window 30000 --circuit-cooldown 60000
```

## Stall backstop (`--stall-threshold`)

- **Known states are detected on every poll** (`-i`, default 1.5 s). The stall threshold
  has nothing to do with that delay.
- `--stall-threshold N` is a **backstop** only: if a non-waiting screen stays static for N
  seconds while the agent is alive **and the adapter recognizes no known state**, smon
  escalates (notify only, never keys).
- Default `0` = off. Suggested `180`.

## Question-screen capture (`smon prompts`)

`smon watch` records waiting question screens to `~/.ist/smon/prompts/YYYY-MM-DD.jsonl`
by default (`promptCapture.enabled`).

```bash
smon prompts stats [--since 24h] [--cli claude]   # captures per prompt signature
smon prompts show <signature-prefix> [--raw]       # example blocks for a signature
smon prompts collect -d                            # read-only collector for ALL ist sessions
smon stop collector                                # stop the collector
```

The collector does no approval, sends no keys and sends no notifications. It runs as a single instance.

## Gatekeeper (shadow mode only)

`smon gatekeeper` is a resident approver for every live ist session. In 0.8.7 it runs
**shadow mode only**: it records prompt windows and gate verdicts in the ledger and
**sends nothing**. It does not replace `smon watch`.

```bash
smon gatekeeper start --shadow -d     # --shadow is required (active mode not implemented)
smon gatekeeper status [--json]
smon gatekeeper stop
```

It also watches the CLIs' own permission files (`<repo>/.claude/settings*.json`) and alerts
`--alert-to` sessions on `CLI-ALLOW-ADDED` (turn off with `--no-cli-watch`).

## Management Commands

```bash
smon status [-n <mgr>] [--json] # running instances + live per-session state + unwatched
smon list                    # sessions available to monitor
smon prompt <session> [-n 50]  # print a session's current screen (raw text)
smon stop                    # stop (scoped to current session)
smon stop <pid|session>      # stop a specific instance
smon stop --all              # stop all instances for current session
smon stop --all-global       # stop ALL instances globally (affects other sessions!)
smon reconnect [pid]         # reconnect to detection-server (current session)
smon reconnect --all         # all instances of current session
smon reconnect --all-global  # all instances globally
smon pass list|explain|add|hold|block|remove|request|report|migrate   # approval rulebook (see smon-approval)
smon config set|get|list     # ~/.ist/smon/config.json
smon prompts stats|show|collect
smon gatekeeper start --shadow|status|stop
```

`smon allow …` and `smon rules …` are **deprecated**. They still work but print a warning and forward
to `smon pass`.

## Reconnect (after a detector-agent restart)

When detector-agent restarts, smon must reconnect to the detection-server:
`smon reconnect` (current session) / `smon reconnect <pid>` / `smon reconnect --all-global`.
Internally this sends SIGUSR1, which drops the connection and reconnects.

Expired token: `smon watch` refuses to start (exit 1) unless `--allow-expired-token`. A
running daemon escalates once and reconnects by itself after `detector-agent login`.

## Manager Session Notes

smon notifications are delivered only while the manager session is **idle**.

```bash
# Wrong: if the manager is blocked, it never gets the notification
sleep 30 && speek worker

# Correct: daemon mode returns the terminal right away
smon watch "worker-*" -n mgr -d
```

## Auto-Suggested Prompts (Ignore)

Suggested text in a worker's idle input box ("What would you like to do next?" and similar)
is generated by the Claude Code UI. It is not a response or a request from the worker. **Ignore it.**

## Logs

`~/.ist/smon/logs/` (`smon-<timestamp>.log`; gatekeeper: `gatekeeper.log`). `smon status`
prints each daemon's log path.
