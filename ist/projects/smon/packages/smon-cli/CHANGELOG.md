# Changelog — @ist/smon-cli

## 0.10.6 (2026-10-31) — security hotfix (branch `hotfix/0.10.6` from v0.10.5)

Backport of F1 stage 1 (T2) from main 90410ef. Nothing else from main is
included: no manager-guard allowlist (1a1d96f), no tmux-dip / terminal-backend
move, and no dependency changes (`@ist/smon-approval` ^0.7.0, `@ist/smon-core`
^0.4.4, all others as in 0.10.5).

### Security — intended behavior change
- New key-confirm guard (`cli/keyConfirmGuard.ts`, `cli/targetVerdict.ts`) sits
  directly over every Approver `smon watch` builds. That covers the primary
  pipeline (worker watch, and foreman-style `smon watch <manager> -s
  gate-then-bot`) and the approve-only and self-watch pipelines.
- A prompt that would confirm another session's dialog is never auto-approved
  when smon has handed that session's pending prompt to a human. This covers
  `imessenger key <S> …` (unless it is Escape, arrows only or a plain "No") and
  `imessenger approve|approve-key <S>`. "Handed to a human" means one of:
  - a fresh live file shows S as `waiting` / `escalated`;
  - in the audit day files of today and yesterday, S's latest escalate,
    "Already escalated" skip, deny, hold, block or "human only" record has no
    later resolution. A resolution is an approve, reject or closed-externally
    record, a no-dialog or prompt-closed skip, or a record of a different
    request.
- Instead the guard escalates with severity `critical`
  (`key-confirm-guard:block:target-escalated`), so the manager is notified, and
  the prompt stays on screen for the human.
- Fail-closed: when the live or audit state cannot be read, the reason is
  `target-unreadable`; when the key/approve target cannot be identified, it is
  `target-unknown`. When smon has no record of S at all, the prompt passes on to
  normal judgement (stage 1).
- Incident 2026-10-30 sub-mgr: prod `gcloud run deploy` and other escalated
  worker prompts were confirmed by `imessenger key <worker> 1 --expect "Yes"`,
  which the gate approved as built-in messaging.
- `optionLabel` is copied locally into `keyConfirmGuard.ts`, because 0.10.x
  `keySelection.ts` does not have it.

### Build
- `prepublishOnly: npm run build`. Before, `glpkg publish` packed whatever
  `dist/` was on disk.

### Tests
- New `keyConfirmGuard.test.ts` (34 tests, the same as main). It covers the
  primary, approve-only and self-watch pipelines, and uses temp audit and live
  dirs, never the real `~/.ist`. All 955 existing 0.10.5 tests pass unchanged
  (989/989).

## 0.10.5 (2026-10-26)

Two changes, released together:
1. **Pattern-based live watch** (47574b1, bf17aaa, 981ed68): explicit sessions
   are one-shot, wildcard patterns follow running sessions live, the first
   registration owns a session, and there is a new `smon sync`. Behavior change
   for `smon watch` / `smon status --json` (`resolvedSessions`), see below.
   Rolling restart from 0.10.4 is safe: explicit entries on standby are listed
   in the state file's `sessions` for 0.10.4 readers.
2. **Event log** (958658b, 961fd00): the daemon writes `watch.start` /
   `watch.stop` / `waiting.transition` / `escalation.delivery` to
   `~/.ist/smon/events/` via `@ist/smon-events ^0.2.0`. Audit lines still queued
   at exit are now flushed.

### Changed — pattern-based live watch (owner design 2026-10-25)
- **Explicit session = one-shot.** `smon watch x` requires `x` to be running
  (else: rejected, not stored). It is also rejected when another daemon already
  owns `x` (explicit or pattern, earlier registration). When `x` stops it leaves
  the watch for good; a new session named `x` is not picked up.
- **Wildcard pattern = live.** `smon watch 'w-*'` is no longer expanded from
  `~/.ist/logs` at start. The daemon watches every *running* match. A match
  that stops is removed in the same poll (no grace). A new running match is
  added in the poll it appears (≤ 1 interval). Running sessions are listed via
  `tmux list-sessions` + isesh registry, on every poll, through smon-core's
  `sessionSource` hook. One listing is shared by all monitors of a daemon.
- One-line notice to the manager per change: `watch: added (pattern 'w-*')`,
  `Session terminated — removed from watch (pattern 'w-*')`,
  `watch: removed (…) — owned by smon PID N`.
- **Ownership: first registration wins.** This holds for explicit and pattern
  entries alike. Each entry stores `registeredAt` in the instance file (additive
  `entries`). A session matching several daemons belongs to the earliest one.
  The others skip it. A per-session claim lock (`~/.ist/smon/claims/<s>.lock`,
  same mechanism as the self-watch lock) makes sure only one daemon acts,
  including when a new session appears. Handover: when the owner leaves, the
  next-earliest match takes the session on its next poll.
- Self-watch can always be overridden. Any explicit or pattern watch of the
  manager by another daemon wins (generalises B1). It is now re-checked every
  poll, not every 10 polls.
- **Daemon lifetime.** If the notify manager stops, the daemon drops its
  patterns, releases its locks and exits. It also exits when it has no pattern,
  no explicit session left and no active self-watch.
- Role-approve patterns now work through the same live watch. Before, they were
  only expanded at start.

### Hardening (QA fix1)
- tmux failures are not read as "every session stopped". Only "no server running"
  (and a socket that is missing or refuses connections) counts as zero sessions.
  Permission denied, File name too long, EAGAIN and similar errors leave the watch
  unchanged. One empty listing right after a non-empty one is treated as unknown.
- Two reactions cannot be undone: exiting because the manager is gone, and
  dropping a one-shot explicit entry. Both need a confirmed stop: the session is
  missing from 2 consecutive listings and `tmux has-session -t =ist--<s>` reports
  it missing. An error does not count as a confirmation.
- State file writes are atomic (temp file + rename). `listRunningInstances`
  never deletes a file it cannot parse while that file's pid is alive. The state
  now records `procStart` (from /proc). A live pid with a different start time
  is a reused pid: the daemon is treated as dead, and `smon sync` skips it.
- A legacy daemon (no `entries`) always counts as the earliest registration,
  because it cannot yield and its `startedAt` drifts.
- The registration time is taken, and the state with `entries` written, before
  the first await. A session with an approval or judgment in flight is not
  yielded until that decision finishes. Without the claim, no keys are sent
  (fire-time check) and no result or escalation is emitted.
- Self-watch vs claim: a claimer does not act on a manager while another daemon
  holds its self-watch lock. The self-watcher yields on the same poll once
  another daemon's registration covers the manager. A legacy self-watcher does
  not yield to a pattern; it simply keeps the manager.
- Instance files are read once per listing.
- Two `smon watch X` started at the same moment can both pass the registration
  check, because neither has written state yet. Both run. The earlier
  `registeredAt` (ties go to the lower pid) watches X; the other keeps X on
  standby and takes over if the first goes away.
- `resolvedSessions` (status `--json`) changes meaning for current daemons. It is
  now the sessions the daemon actually watches (recorded), not pattern matches
  expanded from `~/.ist/logs`. Legacy daemons keep the old expansion.
- Legacy compatibility (QA2 MED-A): the state file's `sessions` also lists explicit
  entries on standby, so a 0.10.4 self-watcher sees the explicit watch and yields
  (no cross-version standby deadlock in a rolling restart). Readers of this version
  still use what the daemon watches (`entries`); ownership rules are unchanged.

### Added
- `smon sync [--json]`: sends SIGUSR2 to every current daemon to reconcile now
  (removes stopped sessions, adds new matches, hands over sessions). Legacy
  daemons are skipped.
- `smon status`: `Pattern:` / `Explicit:` lines with registration time and the
  sessions each pattern brought in. `--json` gets an additive `watch` field
  (schemaVersion stays 1). For current daemons, `resolvedSessions` is what the
  daemon recorded, with no `~/.ist/logs` expansion.

### Added — event log (@ist/smon-events ^0.2.0, smon-audit ^0.2.0)
- The daemon records what it already tracks to `~/.ist/smon/events/<YYYY-MM-DD>.jsonl`
  (format/writing owned by @ist/smon-events): `watch.start`, `watch.stop {reason}`,
  `waiting.transition` (live `waitingStatus` null/pending/judging/escalated) and
  `escalation.delivery` (live `escalation.delivery` null/queued/delivered/failed,
  one escalation = one `at`). No new judgments; wiring lives in `src/cli/eventWiring.ts`.
- The last two are diffs of the daemon's own live state file, polled once per
  interval: a state shorter than one poll may be missed. Escalations cancelled
  before being sent (stale prompt) are not in the live file and are not recorded.
- Flushed by `closeSync()` on process `exit` (event writer + audit sink); the
  shutdown flow is unchanged (synchronous, `process.exit(0)`). Audit lines still
  queued at exit are now written by that `closeSync()` (before, they could be lost).
- Reading the stream: a `watch.start` with no matching `watch.stop` (same
  `daemon`) means the daemon ended abnormally. A waiting run (or escalation)
  still open at `watch.stop` is to be read as closed at that `watch.stop`.

## 0.10.4 (2026-10-24)

### Fixed
- Depends on `@ist/sbot ^2.6.10` (B5, approver input-box recovery). A request
  stuck in the approver's input box is cleared with Esc ×2 and resent once.
  Before, it escalated `approver-input-stuck`, and so did every later request
  to that approver, until a human pressed Esc. A busy approver is never touched.
  The previous `/clear` is awaited before the next request.

## 0.10.3 (2026-10-24)

### Fixed
- MANAGER-GUARD: `imessenger key --help` / `-h` / no arguments (usage only, no
  key pressed) is no longer blocked as `imessenger-key-undecidable`.

### Added (dev)
- `scripts/e2e-guard-corpus.mjs`: replays the managers' real commands from the
  audit log through managerGuard and Tier D, without static allow-patterns, and
  prints each verdict with the deciding matcher.
- B1 multi-daemon integration test with real processes.

## 0.10.2 (2026-10-24)

### Fixed
- **B4 (security): a wrapped `--force` slipped past MANAGER-GUARD.** The dialog
  soft-wraps long commands, and the captured target keeps those breaks. The
  segmenter read them as command separators:
  - `… --expect "1. Yes"\n--force` was judged without `--force` and
    auto-approved (msg-mgr, 2026-10-20).
  - `imessenger\nkey S 1` was not seen as a key command at all.
  - Now a segment that follows an `imessenger key` segment across a newline is
    joined to it when the key command is incomplete, or when the next line
    starts like an argument (`-…`, a digit, a quote, a redirection, a tmux key
    name). `imessenger` alone followed by a `key …` line is joined too.
  - Backstop: a multi-line text with an unattributed `--force` line is
    undecidable.

### Added
- **B2: self-watch escalation.**
  - A self-watched manager's prompt that the guard blocks or cannot decide, or
    that the approver escalates, is now escalated once per prompt. Before, it
    was left silently on screen.
  - Recipient: new config `selfWatchEscalateTo` (session name, no default;
    `""` unsets it), else the manager itself. The manager's dialog is open, so
    imessenger holds the message until it closes.
  - Sender: `smon:<manager>`.
  - Safe prompts are still auto-approved, and worker approve-only stays silent.

## 0.10.1 (2026-10-24)

### Fixed
- **B3: MANAGER-GUARD treated shell redirections as keys.**
  `imessenger key X 1 --expect "Yes" 2>&1 | tail -1` parsed as keys `["1","2>&1"]`,
  so the guard blocked it as `imessenger-key-undecidable` and the manager stalled.
  Redirection words (`2>&1`, `>&2`, `>/dev/null`, `> f`, `2> f`, `&>…`, `>>…`, `< f`)
  are now dropped before the keys are parsed. They are dropped only when
  unquoted, so a quoted `">"` still counts as a key. A here-doc, or an operator
  without a target, is still undecidable and goes to a human. Pipes were
  already split into separate segments.
- **B1: `smon watch <manager> …` was refused as a duplicate** because another
  daemon self-watched that manager.
  - Only an explicit watcher now counts as a duplicate.
  - A self-watch-only daemon releases its lock and goes to standby when an
    explicit watch starts (re-checked while the lock is held, each sync
    period, default 15s). It resumes when the explicit daemon stops.
  - Explicit vs explicit, and a manager-only daemon vs another self-watch, are
    still refused.

## 0.10.0 (2026-10-24) — websearch entries need @ist/smon-approval ^0.8.0

Web search / fetch wildcard passbook matches (design-web-approval-1022).

### Added
- Match `tool:websearch` (web search requests, any query; on disk
  `{"tool":"websearch"}`), plus the `--websearch` shortcut on
  `smon pass add|hold|block`. It is the only form that matches a web search
  (`re:` never tests a query, so existing `re:.*`-style rules cannot leak in).
- Match `domain:*` (on disk `{"domain":"*"}`) = any PUBLIC http(s) host on
  port 80/443; smon-approval guards localhost / private / link-local hosts.
- Wildcard scope guard: `domain:*` and `tool:websearch` on a `fleet` or
  `profile:` scope are refused (exit 3) unless `--force-global`; session and
  crew scopes are fine.
- `smon pass explain --websearch -- '<query>'` (lists tool:websearch entries only).
- The interim regex bridge skips `tool:` entries (and `domain:*`), the same as
  url/domain.

With smon-approval < 0.8.0 the new entries match nothing, so they are fail-closed
no-ops.

### Added — stuck visibility + judging timeout (track A, 2026-10-24)
- `smon status --stuck`: shows only waiting sessions that are dead or blocked.
  Each is classified as `undelivered-escalation`, `orphaned`, `abandoned` or
  `stuck-judging`, derived from the `status --json` fields, with elapsed time
  and a reason. `--json --stuck` adds a `stuck` field (schemaVersion stays 1).
- Config `judgmentTimeoutMs` (default 120000) and `abandonedWaitingMs` (default
  180000), in ms, 0 = off.
- `smon watch` passes `judgmentTimeoutMs` to smon-core 0.4.4 (owner 2026-10-24,
  narrow exception): if a bot judgment runs past it, the prompt is escalated to
  the manager once ("sbot 과잉고민"). Human waiting time is never escalated.
  Requires `@ist/smon-core ^0.4.4`.

## 0.9.1 (2026-10-20)

### Fixed
- [IDLE] / escalation notices from smon-core's notifier (`imessenger send`
  spawned with the inherited env) went out without a sender → the event log
  showed the manager (fromSrc=tmux). The watch daemon now sets
  `process.env.IST_MESSENGER_FROM` = the group sender (`smon:watch-<manager>`,
  no `-n` → `smon:watch`) and `IST_MESSENGER_CALLER=smon-cli` at startup,
  overwriting inherited values. Self-watch / approve pipelines are unaffected
  (smon-approval sets the sender per call, e.g. `smon:<manager>`).

## 0.9.0 (2026-10-20)

Messenger sender attribution (for the imessenger event log / ist-stats) and
delivery-safety fixes.

### Added
- Every input smon types is attributed by env only — `IST_MESSENGER_FROM` and
  `IST_MESSENGER_CALLER=smon-cli` (no `--from` flag: cancel/key/approve/approve-key
  reject it). Explicit values win over the inherited env (a daemon started from a
  manager's pane no longer looks like the manager through TMUX).
  - worker / approve-only groups → `smon:watch-<manager>` (no `-n` → `smon:watch`)
  - the manager (lock-guarded self-watch, or listed into the approve-only group,
    now its own pipeline) → `smon:<manager>`
  - gatekeeper notices → `smon:gatekeeper`; pass-request notices → `smon:pass-request`
  - per-Approver `messengerFrom` (smon-approval 0.7.0); process default
    `setMessengerFrom` = the group sender (Responder path)

### Changed
- `imessenger` CLI timeout 10s → 60s (gatekeeper notice, pass request).
- gatekeeper CLI-allow notices: exit code 3 (undelivered) and a timeout
  (ETIMEDOUT/SIGTERM, delivery uncertain) are never retried — recorded once in
  the ledger (`undelivered` / `uncertain`), timeouts also logged. Prevents the
  same text piling up in the input box.
- deps: `@ist/smon-approval` ^0.7.0.
