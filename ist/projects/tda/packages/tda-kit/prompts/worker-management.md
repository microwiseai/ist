---
description: Worker creation, task assignment, monitoring
when: When managing workers
---

# Worker Management Guide

## Creating Workers

```bash
# Create + launch worker session and record its manager (from Manager session)
itda start MANAGER-ROLE --worker-of MANAGER -w <assigned-repo-path>

# Examples — -w = the worker's default working repo (original checkout), not a view limit
itda start myapp-api --worker-of myapp -w ~/projects/my-app/packages/api
itda start myapp-web --worker-of myapp -w ~/projects/my-app/packages/web

# No -w → inherits the manager's workspace; --worker-of defaults to the calling manager
itda start myapp-w1
```

- `itda start` = `isesh start -p tda-worker -w … -d` + `istate set manager …` in one step.
- If the calling manager cannot be determined, `itda start` errors and asks for `--worker-of` (it never guesses).
- Rare: to create a **manager** from inside a manager, pass `--manager -w <path>`.
- Fallback (still works): `isesh start MANAGER-ROLE -p tda-worker -w <repo> -d` then `istate set manager MANAGER --session MANAGER-ROLE`.

**Worker Naming Convention:**
- `mgr-w1`, `mgr-w2` (general purpose)
- `mgr-frontend`, `mgr-backend` (role-based)
- `mgr-impl`, `mgr-test` (task-based)

## Worker Allocation (Repo Ownership)

Repos are feature-sized units. Allocate by repo:

- **Commit directly to main** in the repo's original checkout. No feature branches by default
  (leftover branches accumulate drift and force repeated merge decisions).
- **Isolate unverified changes with a prerelease, not branches**: commit (main) → release a
  prerelease version via your conventions' release flow → consumers install that explicit version.
- **No isolation tricks**: no `git worktree`, no scratchpad/`/tmp` clones, no manual `npm link`/
  `node_modules` symlink/alias overrides (common agent default, not our method — `/tmp` loss, approval-prompt flood).
  Cross-package changes: report to the Manager / follow your conventions' release flow.
- **Done = committed on main** (+ prerelease if your conventions require it). Never finish with a branch left open.
  Leftover branches found at task start: merge to main or discard first.
- **One repo = one package** (not one worker). Splitting repos per package keeps the folder
  layout (gitdot project → nested packages); a repo is only a version/history boundary.
  A worker's scope is free — one package, a project, or several packages (repos).
  `-w` sets its default working repo (cwd), not a view limit.
- **Never two sessions editing one repo at the same time.** Parallel work on one repo →
  sequence it, don't isolate it. Several workers seem to need one repo concurrently → wrong
  allocation (SRP violation signal): do not isolate; propose a repo split to the owner.

## CLI Type Selection

Create workers with different CLIs for integration testing:

```bash
# Claude CLI (default)
itda start WORKER --worker-of MANAGER -w <repo> --cli claude

# Cursor CLI
itda start WORKER --worker-of MANAGER -w <repo> --cli cursor
```

`--cli` is passed through to `isesh start --cli` (claude, cursor, codex, gemini, copilot, agy).
On a **restart** of an existing session, `--cli` permanently changes that session's stored CLI.

**Recommended for integration testing:**
- Use both claude/cursor when creating multiple workers
- Example: impl worker with claude, test worker with cursor

## State Scope Discipline

State is NOT a shared brain. Never use `global` as a scratchpad for per-session
notes, hand-offs, or status logs — it pollutes the shared contract space. Context goes to
`architecture/`, `ilogsession`/git log and `imessenger` (see your profile); state only holds what those can't.

> **State CLI = `istate`** (from `@ist/istate` ≥ 0.6; data in `~/.ist/state`). Scopes: `session` | `namespace` |
> `global` (`profile` is a deprecated alias of `namespace` — don't use it). `istate` run outside
> a session with no target errors out — pass `--session <name>` / `--namespace <ns>` explicitly in that case.

**Which scope? (decision tree)**

| Intent | Scope | Command |
|--------|-------|---------|
| Short-lived runtime value, not recoverable elsewhere | `session` (default), `--ttl` required | `istate set <k> <v> --ttl 12h` |
| Durable shared contract (owner-approved) | `global` + `--durable` | `istate set <k> <v> --scope global --durable --allow-global --reason "<why>"` |

**Lifecycle CLIs** (`istate`):
- `istate set <k> <v> --ttl 7d|12h|30m` — auto-expire after a duration.
- `istate set <k> <v> --durable` — mark a durable contract (never expires, never gc'd).
- `istate list --stale` — show only expired keys; `-v` adds a metadata summary (author/age/expiry).
- `istate gc [--mine] [--dry-run] [--scope <s>]` — archive-first GC: expired non-durable
  keys move to `~/.ist/state/archive/<scope>/` (kept 30 days, then hard-deleted). `--durable`
  keys are never touched; `--dry-run` previews; `--mine` limits to keys you authored.

**On task/session completion, clean up your own one-off keys**: run `istate gc --mine`
(or `istate delete <key>`). Don't leave one-off keys lying around.

## Assigning Tasks

```bash
# Send task
imessenger send WORKER "Task description"
```

## Monitoring

### Session Logs (ilogsession tail)
```bash
ilogsession tail WORKER           # Last 50 lines (default)
ilogsession tail WORKER -n 100    # Last 100 lines
ilogsession tail WORKER -r 2      # Previous run logs
```

### Session Monitor (smon watch)

- 매니저 self-watch: 시작 시 `smon watch -n MANAGER -d` (세션 인자 없음) — 매니저 자신의 승인 대기를 smon이 처리. 워커 watch에도 자동 포함, 매니저당 데몬 1개(중복 실행 안전).
- 규칙/봇으로 못 정한 프롬프트는 화면에 남음 → 사용자 판단. 기본값: `smon config set selfWatch true|false`.

## Manager Role Principles

**DO:**
- Break down tasks and delegate
- Monitor worker progress
- Approve routine permission requests
- Report progress to user

**DON'T:**
- Write code directly (delegate to workers)
- Make architecture/security decisions (ask user)

## Full Example

```bash
# 1. Create worker and assign task
itda start myapp-impl --worker-of myapp -w ~/projects/my-app
imessenger send myapp-impl "Implement login API"

# 2. Check logs
ilogsession tail myapp-impl -n 100
```
