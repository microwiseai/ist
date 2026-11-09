# Changelog

## 0.7.1 (2026-10-31) — security hotfix: env wrapper bypass of the remote-write DENY

Based on v0.7.0. Ship it together with `@ist/sbot` 2.6.11.

### Fixed
- `stripWrappers` did not know that `env -C/--chdir` and `env -u/--unset` take
  a value. `env -C /x glpkg publish` was read as the program `/x`, so the
  remote-write denylist did not fire. sbot SAFE `^(env|printenv)` then
  approved it. Now `env -C /x glpkg publish` → DENY
  (`tierD:deny:remote-write`). `--chdir=/x`, `-C/x`, clusters like `-iC /x`,
  the flags `-i -0 -v -`, `NAME=val` and `--` are handled too.
- `env -S` and unknown env options stop the unwrap there. sbot ≥ 2.6.11
  labels them undeterminable, so they go to a human (NO_MATCH humanOnly).
  The same goes for `find -exec/-execdir/-ok/-okdir`.
- `env -C /x rm -rf ~` → DENY through sbot ≥ 2.6.11.

### Tests
- New `hotfix-0.7.1-envWrapper.test.ts`. The checks that need sbot 2.6.11
  are skipped while an older sbot is installed.
- policy1009: `ls .*` now expects "rules decide, not human-only" (from
  master f955236). This matches the sbot 2.6.6 rule that a dot-only wildcard
  names no dot secret. `*/.ssh/*`, `**/.npmrc`, `~/.npmrc`, `~/.ssh` and the
  glpkg token still go to a human.

## 0.7.0

### Added
- Sender attribution for the imessenger event log. Every imessenger call
  (`key`, `cancel`, `send`) now runs with env
  `IST_MESSENGER_FROM=<sender>` and `IST_MESSENGER_CALLER=smon-approval`.
  No `--from` flag is passed: messenger-cli 0.6.x accepts `--from` on `send`
  only and rejects it on `key`/`cancel`/`approve` ("Unsupported option",
  exit 1, nothing sent). Old CLIs ignore the env and new ones read it, so the
  deploy order does not matter. The sender overrides any `IST_MESSENGER_FROM`
  inherited from a manager's env (e.g. under `smon -d`).
- How a caller sets the sender:
  - `new Approver({ messengerFrom: 'smon:<watch>' })` (self-watch:
    `'smon:<manager>'`) → used for that Approver's approve/approve-key/reject.
  - `new KeySender({ messengerFrom })` (same, lower level).
  - `setMessengerFrom(from)` → process-wide default, also used by the
    Responder transport (`send`/`cancel`). Unset → `'smon'`.
  - Also exported: `getMessengerFrom`, `messengerEnv`, `MESSENGER_CALLER`,
    `DEFAULT_MESSENGER_FROM`.

### Changed
- Reject goes through `imessenger key <s> Escape` instead of a direct
  `tmux send-keys Escape`, so it is recorded with the sender like approvals.
  `key` presses Escape only while a dialog is open: when the dialog is already
  gone (exit 7) nothing is sent and reject returns false (an Escape then would
  interrupt the session's running work). Other imessenger errors → false, no
  tmux fallback. Only when imessenger is not installed (ENOENT) does it fall
  back to the old `tmux send-keys -t "=ist--<s>:" Escape` (unrecorded, logged).
- Approvals use `imessenger key` (messenger-cli ≥ 0.6.0) — from 07d7d0a,
  first released here.
