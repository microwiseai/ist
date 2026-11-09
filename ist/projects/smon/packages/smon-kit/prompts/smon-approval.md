---
description: smon auto-approval system — passbook (smon pass), Tier model, built-in protections, strategies, multi-provider adapters
when: When configuring smon auto-approval (passbook entries / strategy / bot)
---

# smon Auto-Approval System

> Reflects **smon 0.8.7**. SSOT = `smon pass --help`, `smon pass <cmd> --help`,
> `smon watch --help`, `smon config --help`.

## Overview

smon watches sessions, detects each agent's permission prompt, and decides
whether to approve it automatically. Detection and the approval keystroke are
**CLI-agnostic**: they go through the watched session's **CLI adapter**
(claude / codex / cursor / gemini / agy / copilot / …).

Flow: agent permission prompt → **adapter** detects it and extracts the target
(command / path / fetch URL) → **Tier D** (built-in protections + passbook) decides →
approve / hand off to the Tier B bot / escalate to a human.

## Decision model (Tiers)

- **Tier D: deterministic gate (no LLM).** Fixed order:
  1. **Built-in protections**, which you cannot override:
     - safety denylist (e.g. `sudo`, `curl … | sh`, writes to system paths) → **block**
     - rules-guard: writes to `~/.ist/smon`, `~/.ist/sbot`, `passbook.json` → **block**
     - remote writes (e.g. `git push`) → **block**
     - `imessenger approve <S> N` with N ≥ 2 (a non-default / "remember" option) → **block**
     - credential-like paths (`.env`, `credentials.txt`, `secret.txt`, …) → **hold** (human only, no bot)
  2. **Passbook** entries (`smon pass`). Strength comes first: **block > hold > pass**.
  3. Built-in SAFE allowlist.
  4. Otherwise **no match**, which goes to Tier B or a human.
- **Tier B: bot judgment (optional).** Only for no-match, and only when the strategy
  enables the bot (`gate-then-bot` or `bot-first`). A separate AI CLI session (sbot)
  judges. While it runs, `smon status` shows the session as `waiting:judging`.
- **Tier H: human escalation.** Everything else goes to the manager
  (`waiting:escalated` in `smon status`).

The passbook can **raise** a built-in result (to hold/block) but can **never lower** it to pass.

### Compound commands are checked per segment

Bash commands are split on `&&` `||` `;` `|` and newlines. **Every segment** must be passed
(`cd` and variable assignment count as context). One remote-write or denylisted segment
blocks the whole command. Commands that cannot be parsed (some loops, `$( )`,
`bash -c` …) are not auto-approved and go to a human.

```
git status && rm -rf build     → none (rm -rf build has no pass)   → bot / human
npm test; git push origin main → block (remote-write: git push)
```

Check any case with `smon pass explain` (below). Don't guess.

## smon pass — the passbook (`~/.ist/smon/passbook.json`)

`smon allow` and `smon rules` are **deprecated**. They still run, print a warning, and
forward to `smon pass` (`allow add`→`pass add`, `allow deny`→`pass block`,
`allow remove`→`pass remove`, `rules list|explain`→`pass list|explain`).

### Effects

| Command | Effect |
|---------|--------|
| `smon pass add <match>` | **pass**: smon sends the one-time approve key |
| `smon pass hold <match>` | **hold**: always escalate. The bot is not consulted |
| `smon pass block <match>` | **block**: escalate as a refusal, with a warning |
| `smon pass remove <id\|match>` | remove by id (`p_xxxxxxxx`) or exact match text (when unambiguous) |

### Match syntax

| Match | Meaning |
|-------|---------|
| `cmd:<program>[ <subcommand>]` | program (+ subcommand), e.g. `cmd:git status`, `cmd:imessenger send` |
| `re:<regex>` | regex. By default it is tested against **each segment** (`--reach segment`). `--reach whole` tests the full command line |
| `script:</abs/path>[#sha256]` | a specific script (an optional hash pins its content) |
| `url:<http(s) URL>` / `--url` | fetch requests only: URL prefix on a path boundary |
| `domain:<host\|*.host>` / `--domain` | fetch requests only: exact host, or any subdomain (`*.x.com`, apex excluded) |

Matches are on the command/path text, **not** Claude Code tool syntax (`Bash(git:*)` won't work).

### Scope

`--scope fleet | profile:<p> | session:<name|glob> | crew:<manager>`

- In a **manager session**, the default is `crew:<that manager>` (its workers; the
  manager itself is not included, so use `session:<mgr>` for that).
- From the **owner terminal**, `--scope` is required.
- **Workers cannot write entries.** They ask with `smon pass request`.

```bash
# manager: let my workers run the test script
smon pass add 're:^npm (test|run build)$' --note "crew build/test"
# manager: never auto-approve deploys for my crew
smon pass hold 'cmd:glpkg publish' --note "owner approves releases"
# owner terminal: fleet-wide block
smon pass block 'cmd:tmux send-keys' --scope fleet
# fetch allow for one domain
smon pass add --domain docs.example.com --note "docs lookups"
```

### Inspect before you add

```bash
smon pass list [--session S] [--scope SC] [--json]      # strongest effect first, then narrowest scope
smon pass explain --session S -- '<command>'             # verdict + applicable entries
smon pass explain --session S --fetch -- '<url>'         # fetch request
smon pass report [--since 24h] [--top 10] [--json]       # ledger summary: waiting episodes, verdicts,
                                                         # additions to the CLIs' own permission files
```

`explain` prints `verdict: pass|hold|block|none — <reason>` and lists the entries that apply,
plus any built-in or legacy entries that match.

### Worker requests

```bash
# worker
smon pass request 'cmd:pnpm build' --why "needed for the release build"
# manager (or owner)
smon pass request --list [--all] [--json]
smon pass add --from-request q_xxxxxxxx          # accept (scope defaults to crew:<mgr>)
smon pass request --close q_xxxxxxxx --why "use npm instead"   # decline
```

### Legacy rules and migration

The old `~/.ist/smon/allow-patterns.json` regexes are still read as fleet **pass** entries.
They show up as `legacy_N` in `explain`/`list`, and `smon watch --allow` still merges into them.
`smon pass migrate [--dry-run]` (owner terminal) imports them, plus the sbot config overrides,
into the passbook.

> ⚠️ Legacy prefix regexes like `^cat ` / `^echo ` / `^grep ` are broad: they pass
> `cat .env.example`, `ls /etc/` and so on. Prefer narrow `cmd:` entries scoped to
> `crew:`/`session:` over new fleet-wide regexes.

## Strategy

Resolution: explicit `-s/--strategy` > `~/.ist/smon/config.json` `strategy` > built-in
`deterministic` (= gate-only).

| Level | Name (aliases) | Behaviour |
|-------|----------------|-----------|
| L1 | `gate-only` (`deterministic`) | Tier D only. No match → human |
| L2 | `gate-then-bot` (`session`, `bot`), **recommended** | Tier D. No match → Tier B bot. Bot unsure → human |
| L3 | `bot-first` | Bot judges every request. Built-in blocks still apply first |
| – | `notify-only` | Never sends keys. Every prompt is reported with the verdict it would have given |

- Many workers with repetitive build/test/package commands → **gate-then-bot**
  (`smon config set strategy gate-then-bot`).
- Small or sensitive job, or no bot CLI available → gate-only.
- `--role approve`: send the approval key **only** on a deterministic match. Otherwise do
  nothing (no notice, no bot).

### Tier B bot = a separate AI CLI session

| flag | purpose | default |
|------|---------|---------|
| `-s gate-then-bot` / `bot-first` | turn Tier B **on** | off (`deterministic`) |
| `--approver-cli <type>` | `claude` \| `codex` \| `cursor` \| `gemini` | config `approverCli`, else isesh default |
| `--profile <name>` | profile the bot session runs under | `sbot` |
| `--approver-prompt <text>` | inline judging prompt (temp profile) | – |
| `--approver-profile-file <path>` | custom approver profile `.md` | – |
| `--timeout <ms>` | bot decision timeout | `40000` |
| `--long-judgment-notice <ms>` | one info notice when a judgment runs this long (`0` = off) | `300000` |

Precedence: `--approver-prompt` > `--approver-profile-file` > `--profile`. None of these
apply under gate-only. A prompt cannot undo built-in blocks or passbook block/hold.
The bot's CLI does not have to match the watched sessions' CLI.

Related safety knobs (all strategies): circuit breaker (`--circuit-threshold 3` /
`--circuit-window 30000` / `--circuit-cooldown 300000`) and `--no-require-visible-menu`.
See `smon-usage`.

## smon config (`~/.ist/smon/config.json`)

```bash
smon config set strategy gate-then-bot
smon config get strategy
smon config list
```

| Key | Values |
|-----|--------|
| `strategy` | gate-only \| gate-then-bot \| bot-first \| notify-only \| deterministic \| session \| bot |
| `server` | detection server URL or alias |
| `approverCli` | claude \| codex \| cursor \| gemini |
| `promptCapture.enabled` / `promptCapture.rawTail` | true \| false |
| `escalationDetail` | line \| prompt \| full \| tail:N |
| `notifyOnly` | true \| false |
| `longJudgmentNoticeMs` | ms, `0` = off |

Config is read when a daemon starts, so restart running daemons after changing it.

## Manager guard (self-watch)

With `smon watch --self-watch -n <mgr>`, the manager's own prompts go through the same
gate. Two commands are **never** auto-approved on the manager:
`imessenger approve <S> N` with N ≥ 2, and `tmux send-keys` / `tmux send`. Those prompts
stay on screen for the human. Detection is per segment, so a message that only
*mentions* such a command is not blocked.

## Multi-provider adapters

`smon watch` registers one pattern provider per distinct cliType among the watched
sessions, using each session's published CLI adapter. The startup log shows which:

```
Providers: codex (adapter-backed detection)
Fallback: claude (built-in patterns — no adapter)
```

- Sessions with an adapter get adapter-backed detection and the adapter's own approval key.
- Sessions without one keep smon's built-in Claude-oriented patterns.
- cliType comes from the session metadata file.

| CLI | approval keystroke | mechanism |
|-----|--------------------|-----------|
| **claude** | numbered menu option `1` + Enter | `imessenger approve "<sess>" [<option>]` |
| **codex / others** | adapter key, e.g. codex `y` with **no** Enter | `imessenger approve-key "<sess>" "<key>"` |

Mis-fire guard: before sending an adapter key, smon asks the adapter's `canFire(screen)`.
If the prompt is not fully rendered, no key is sent (fallback or escalate).

## Rich responses (optional @ist/smon-responder)

Prompts that need more than a yes-key (menu select, free text, select-then-text) go through
the **optional** `@ist/smon-responder`. If it is not installed or not entitled, `smon watch`
still runs, and those prompts **escalate to a human** instead. This is normal, not an error.

## Claude risky-shell warning recognition

smon recognizes the warning text Claude Code renders ("brace expansion", "expansion
obfuscation", "compound command", …) and treats that screen as a bash permission prompt.
smon does not raise these warnings itself.

---

Documented runtime (2026-10-19): `smon --version` **0.8.7** (@ist/smon-cli 0.8.7,
installed with this kit). Main deps: smon-core ^0.4.3 · smon-approval ^0.6.11 ·
sbot ^2.6.5 · smon-audit ^0.1.0 · smon-debugger ^0.1.2 · smon-responder (optional).
Since 0.6.0: `smon pass` passbook (allow/rules deprecated), per-segment compound checks,
live per-session `smon status` (judging/escalated/pending, unwatched), `--self-watch` +
manager guard, `--notify-only`/`--role`, `smon prompts`, `smon gatekeeper` (shadow only),
more `smon config` keys.
