# Changelog — @ist/smon-core

## 0.4.4

### Feature: judgment timeout — sbot over-judging ('과잉고민') escalation (owner 2026-10-24)

Narrow exception to "elapsed time is never a reason to escalate" (owner 2026-10-10).

- New option `judgmentTimeoutMs`: when a bot judgment (live `waiting:judging`)
  has been in flight longer than this, the prompt is escalated to the manager
  ONCE per prompt identity (`sbot 과잉고민 (over-judging): …` + full target).
  The judgment is not cut. If the bot approves later, the prompt moves on. If
  it escalates later, the once-per-prompt mark suppresses the duplicate.
- Human waiting time is still never a reason to escalate. This applies only
  to bot judging time.
- Core default `0` = off (opt-in). smon-cli passes config `judgmentTimeoutMs`
  (default 120000).
- Note: with the CLI defaults (judgmentTimeoutMs 120000 < longJudgmentNoticeMs
  300000) a judgment is escalated at 2 min, so in practice the 5-min
  long-judgment notice is not sent. The values are unchanged.
- Release status (2026-10-24): committed but NOT published. `glpkg publish dev`
  failed in the dev environment (registry access). To use this in live daemons,
  run `glpkg publish dev` here once the registry is reachable, then
  `glpkg install` in smon-cli (it currently installs 0.4.3, which ignores the
  option) and restart the daemons.

### Fix: escalation flood after a failed delivery (status-mgr report, 2026-10-23)

One prompt = one escalation; a delivery failure no longer creates a new one.

- A failed delivery keeps the prompt marked (`alertInFlight`). Before, the
  failure removed the mark and the safety net / hard cap made a NEW escalation
  (new screen file) for the same prompt on the next poll. With exit 3 every
  ~9s this produced 9 escalations, all typed into the manager's input box.
- Nothing typed (busy and gave up, backlog dropped, other errors): the SAME
  escalation (same line, same screen file) is re-sent with backoff
  (`ESCALATION_RESEND_BACKOFF_MS` 15s, 30s, 60s, 120s, then every 300s) while the
  prompt is still pending.
- exit 3 (`inputPending` on the outcome) or a killed send (`uncertain`): the
  text may still be in the recipient's input box, so it is never typed again.
  The recipient pane is only re-checked (`INPUT_PENDING_RECHECK_MS`): its
  bottom `INPUT_PENDING_TAIL_LINES` (15) lines, whitespace removed, are
  searched for the escalation's screen-file path (no CLI layout assumed). Once
  the path is gone from there, the escalation counts as delivered. If the
  screen cannot be read, the result is unknown and it is checked again later.
- A stale drop (the prompt is gone) still removes the mark, as before.
- `Notifier.notify` accepts `detailFile` so that a re-send reuses the screen file.

### Delivery hardened against messenger-cli 0.7.0

Manager-message delivery is hardened against the installed messenger-cli 0.7.0.

Not shipped, and why: support for messenger-cli 0.8.0 (`submit`, the per-target
lock, `--json`, detailed exit codes) is left out. messenger-cli 0.8.0 is held
back and not released, and delivery confirmation is being prototyped in a
separate package. smon-core handles only the exit codes that 0.7.0 actually
returns for `send`.

- Exit codes (messenger-cli 0.7.0 `send`):
  - 0: delivered.
  - 5 (`guard-blocked`, dialog open, nothing typed): existing HOLD re-send.
  - 3 (`NOT_DELIVERED`: stuck / lost / dialog-open): logged as failed with
    the stderr reason. It is **not retried**, because the text may still be in
    the input box and a re-send could duplicate it. The backlog is kept.
    `EXIT_NOT_DELIVERED` = 3 is exported.
  - 1 and any other code: logged as failed with the stderr reason, no retry.
  - Exit 6 handling is unchanged from 0.4.3. 0.7.0 reserves 6 and does not return it.
- `DEFAULT_SEND_TIMEOUT_MS` stays at 30s as a safety net and is now exported. A
  send that we kill on timeout is **uncertain**: it is never retried (no
  duplicate), it is logged as `[DELIVER-UNCERTAIN]`, and its outcome is `failed`
  with `uncertain: true`. The backlog behind it is kept.
- imessenger is spawned with an explicit env: it inherits `process.env`
  (smon-cli ≥ 0.9.1 sets `IST_MESSENGER_FROM` / `IST_MESSENGER_CALLER` there).
  The new `DelivererOptions.messengerFrom` overrides only `IST_MESSENGER_FROM`.
  `IST_MESSENGER_CALLER` is never invented. `buildMessengerEnv` is exported.
- The `runSend` test seam now receives the child env as a 5th argument.
  `runImessengerSend(cmd, t, m, timeoutMs)` with 4 arguments still inherits the env.
