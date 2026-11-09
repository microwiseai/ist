---
description: Troubleshooting common smon issues
when: When smon is not working as expected
---

# smon Troubleshooting

> Reflects **smon 0.8.7** (`smon --version`). If yours differs, go by `--help`.

## Start here: `smon status -n <manager>`

```bash
smon status -n <manager>          # add --json for scripts
```

| Shows | Meaning / action |
|-------|------------------|
| `waiting:judging` | The bot is judging. **Don't touch it** |
| `waiting:escalated` | Handed to you. Handle it (see `reason:` / `file:`) |
| `waiting:pending` for a long time | Not being handled. `smon prompt <s>` to look, then check the daemon log |
| `⚠️ WAITING` under `=== Unwatched sessions ===` | No smon daemon lists it, so nobody will answer. Handle it, or `smon watch` it |
| `(listed by PID N without a live file …)` | That daemon runs an old smon-core. Restart it |
| `Live: STALE — pid not alive` / `not updated for Ns` | The daemon is dead or hung. `smon stop <pid>`, then start it again |
| `⚠️ LEGACY DAEMON (version …)` | An old daemon without the current safety features. Restart it with the current smon |
| `Mode: NOTIFY-ONLY (…)` | It sends no keys by design (flag / config / session marker) |

**Only step in on `waiting:escalated` or an Unwatched `⚠️ WAITING`.**

## smon watch is not sending notifications

**Cause:** the manager session is blocked (sleep, a long-running command, …). Notices are
delivered only while it is idle.

```bash
isesh status manager-name
```

**Fix:** keep the manager idle. Use daemon mode instead of blocking commands.

## `smon watch` exits right away: token expired

The IST session token (JWT exp) has expired, so smon refuses to start (exit 1). Fix it with
`detector-agent login`, then start again. `--allow-expired-token` starts anyway. smon
then escalates once and reconnects by itself after login.

## "No server" status keeps repeating

**Cause:** no agent is actually running in the watched session.

```bash
smon list
isesh status worker-name
```

smon does not resubscribe sessions with no agent, and it throttles the log line.
`smon watch` starts detector-agent itself when needed.

## Auto-approval doesn't happen

```bash
smon pass explain --session <worker> -- '<the exact command>'
smon pass list --session <worker>
```

- `verdict: none`: no entry passes it. Under gate-then-bot it goes to the bot, otherwise
  to you. Add a narrow entry (`smon pass add 'cmd:<program> <sub>'`) from the manager, or
  have the worker run `smon pass request …`.
- **Compound command**: **every** segment needs a pass. `git status && rm -rf build`
  is `none` even with `cmd:git status` passed. `explain` shows which segment is `?`.
- `verdict: hold — …sensitive-path…`: credential-like path (`.env`, `*secret*`,
  `credentials*`). Human only by design. A pass entry cannot override it.
- `verdict: block — Dangerous command / remote-write / rules-guard`: built-in. A pass
  entry cannot override it. Approve it manually if it is genuinely fine.
- Matches are on command text (`cmd:`, `re:`), **not** Claude tool syntax (`Bash(git:*)`).
- `smon allow` / `smon rules` are deprecated (they forward to `smon pass` with a warning).
- Workers get `refused` from `smon pass add`. That is expected: only a manager or the owner
  terminal writes entries. Workers use `smon pass request`.
- The circuit breaker may be open (below).

### Non-claude (codex etc.) session not auto-approved

- Check the startup log's `Providers:` line. A codex session should show
  `Providers: codex (adapter-backed detection)`. `Fallback: codex …` means the adapter
  is not on the install path → install `smon-cli` as a whole (adapters are bundled in its
  tree; installing them separately risks a dual singleton).
- The codex approval key is raw `y` (no Enter). If the adapter's `canFire` sees an
  incomplete prompt, it doesn't fire. Retry once the prompt is fully rendered.
- Make sure the session metadata cliType matches the real CLI.

### Auto-approval pauses, then resumes (circuit breaker)

Default: 3 auto-approvals within 30 s → circuit OPEN → no auto-approval for 5 min (300000 ms).
For bursty work, tune it: `--circuit-threshold 10 --circuit-cooldown 60000` (window: `--circuit-window <ms>`).

### Manager's own prompt not auto-approved (self-watch)

- Is self-watch on? `smon status -n <mgr>` should show `Self-watch: <mgr> — active`.
  `standby` means another daemon holds the lock. `off` means no daemon was started with `--self-watch`.
- `imessenger approve <S> N` (N ≥ 2) and `tmux send-keys` are **never** auto-approved on
  the manager (manager guard). This is by design.

## Known issues

### (a) "Unparseable/unknown permission prompt" escalation while a command runs (false positive)

A worker is **running** a command (`Running…`, `esc to interrupt`), yet smon escalates it as
an unparseable prompt. It is not a permission prompt, so **send no keys**. Check with
`smon prompt <worker>` and ignore it until the command finishes.

### (b) First launch of a new worker: folder trust dialog → session exits

When a new worker's Claude Code first starts, it shows **"Do you trust the files in this folder?"**.
An `imessenger send` (with Enter) or `imessenger approve` at that moment presses the
**default `No, exit`** and the session terminates.

```bash
smon prompt <worker>      # confirm it's the trust dialog (read-only)
```

Send **no keys** to this dialog — no `imessenger send`/`approve`/`key`, and never tmux directly.
Escalate to the human (owner); they accept it in the worker's terminal. Automatic,
CLI-agnostic handling is being designed; until it ships, sessions only escalate.

Prevention: don't message/approve a new worker before checking its screen.

Screens: `smon prompt` / `ilogsession tail`. Keys: `imessenger key` / `cancel`.
Do not call `tmux send-keys`/`capture-pane` directly.

### (c) Silent stop on an unknown screen

Known states are detected every poll (`-i`, default 1.5 s). Other static screens are not
reported by default. Turn on the backstop with `--stall-threshold 180`.

## Investigating what happened

```bash
smon pass report --since 24h          # waiting episodes and verdicts (read-only ledger)
smon prompts stats --since 24h        # which question screens keep appearing
smon prompts show <signature> --raw   # examples
ls ~/.ist/smon/logs/                  # daemon logs (smon status prints each path)
```

## smon gets no status after a detector-agent restart

```bash
smon reconnect               # current session
smon reconnect <pid>         # one instance
smon reconnect --all-global  # every instance
```

## General fix: restart

```bash
smon reconnect                         # 1. lightest fix
smon stop --all                        # 2. full restart
smon watch "worker-*" -n manager-name -d
```

Config (`~/.ist/smon/config.json`) is read only at daemon start, so restart after `smon config set`.
