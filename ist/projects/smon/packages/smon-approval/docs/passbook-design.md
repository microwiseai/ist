# passbook: design for smon's own auto-approval rulebook and its standalone approver

- Status: **design v3 (2026-10-09; v1 owner decisions + v2 general-mgr/owner requests: CLI-neutral responses, imessenger approve removed, crew-scoped replies, whole prompt window + v3 owner decisions: coexist with CLI permissions, answer cache, imessenger --into-prompt, CLI adapter paths).**
- Implementation (smon-approval): P1 1ae147b, P3 b0964b1 / 0aec502, P4 fa09c90 (injected analyzer, unreleased), CLI adapter paths e07d1bd, v3 Responder / cache e973a52. Released in 0.6.0: up to 9be0b2c.
- Inputs: `~/.ist/smon/analysis-1009/{approval,cli,core,xref}.md`
- Scope: smon-approval / smon-cli / smon-core / sbot / command-analyzer

## Principle: coexist with the CLI's own permission system (owner v3, 2026-10-09)
- smon does **not** override or disable the CLI's own permission mechanisms: Claude Code `permissions.allow`, `bypassPermissions`, `acceptEdits`, or their equivalents in other CLIs.
  - Whatever the CLI lets through without a prompt never reaches smon. smon judges only the prompts the CLI actually shows.
- The **managed-settings enforcement plan is dropped**: `/etc/claude-code/managed-settings.json` with `allowManagedPermissionRulesOnly` and `disableBypassPermissionsMode`, xref.md §3.
- What smon does hold firmly:
  - a session must not **write its own CLI permission configuration** (§15; rules-guard-level block);
  - smon itself never chooses "don't ask again" (§7).

## 0. Problems (from the analyses)

1. **Scoped rules exist in code but do nothing.**
   - Rules can be written for global, profile, session or workers-of.
   - But `SCOPED_RULE_WRITES_ENABLED=false`, and the gate enforces only `all`+allow+regex.
   - `TierDOptions` has no session context.
2. **Approval is tied to `smon watch`.**
   - A session no watcher covers gets no auto-approval at all.
   - That includes a manager with self-watch off (the default).
   - As a result, the manager's `imessenger`/`isesh`/`smon` calls all land on the owner's screen.
3. **Rules are never consulted for unparseable commands** (heredoc, for, `$()`, variables).
   - Example: `cd <scratchpad>; python3 - <<EOF` is human-only even though `^cd ` and `^python` exist.
4. **The names look like Claude Code's** (`allow`/`deny`, `allowedTools`, `Bash(x:*)`, `--allow`).
   - Sessions go to settings.json instead.
   - Choosing "2. Yes, and don't ask again" piles up rules in `settings.local.json` (3,888 entries).
   - allow-patterns.json also holds 17 dead `Bash(...)` rules.
5. **Workers have no way to request a rule.**
   - On the legacy path, a manager's `smon allow add` silently becomes fleet-wide (permission escalation).
6. **The manager guard hard-codes `imessenger approve/cancel` as human-only.** In v2, `approve`/`approve-key` are removed and answers are unified into send/cancel (§6).
   - The guard is a hard-coded block, while the owner's direction is to decide this with rules.
7. **Multi-select misclassification** (sbot patterns.ts:542).
   - `[ ]` in the echoed command text is read as a checkbox, so the prompt is escalated.

8. **Approval wait records are scattered and incomplete.**
   - Three places: audit, prompts, escalations.
   - The command is truncated, and Claude's reason phrase and option wording are not kept.
   - Who resolved it and after how long is not recorded at all.
   - So nothing can show "what keeps blocking work". Covered by §11.
9. **The circuit breaker (3 approvals in 30 s → 300 s silent stop) trips on normal consecutive approvals.** Covered by §12.

## 1. Naming (no Claude Code terms anywhere)

| Concept | Name | Never use |
|---|---|---|
| Rulebook file | `~/.ist/smon/passbook.json` | allow-patterns, settings, permissions |
| Command | `smon pass add\|hold\|block\|remove\|list\|explain\|request` | allow, deny, ask, permit |
| Effect | `pass` (approval decided; the judge types the input, §3A) / `hold` (always escalate, bot not consulted) / `block` (escalate as DENY + warning) | allow/deny/ask |
| Match | `re:<regex>`, `cmd:<program>[ <subcmd>]` (structural), `script:<abs path>[#sha256]` | `Bash(...)`, tool names |
| Scope | `fleet`, `profile:<p>`, `session:<glob>`, `crew:<mgr>` | global/user/project/local, all, workers-of |
| Resident approver | `smon gatekeeper` (§3) | — |

- In user-facing text (help, errors, escalation lines, prompts), the strings `allow`, `deny`, `ask`, `permissions`, `allowedTools`, `settings.json` and `Bash(` appear **only** in migration warnings.
- The internal type names `AutoApproveRules` and `allowedTools.ts` are renamed in the same phase (§9 P4):
  - `PassRules`
  - `allowedTools.ts` is deleted.
- The `smon allow` and `smon rules` commands:
  - P1: become deprecated aliases (print a warning and forward to the `pass` equivalent).
  - P5: are removed.

## 2. passbook.json schema and evaluation

```jsonc
{
  "schemaVersion": 1,
  "entries": [
    {
      "id": "p_3fa1c2d9",                 // stable id (remove/explain)
      "scope": "crew:smon-mgr",           // fleet | profile:<p> | session:<glob> | crew:<mgr>
      "effect": "pass",                   // pass | hold | block
      "match": { "cmd": "imessenger send" },   // or { "re": "^npm (test|run build)\\b" } / { "script": "/abs/esc.sh", "sha256": "…" }
      "reach": "segment",                 // segment (default) | whole
      "note": "manager↔worker messages",
      "by": "owner" | "smon-mgr",         // writer
      "at": "2026-10-09T09:00:00Z",
      "from": "migrated:allow-patterns" | "request:smon-mgr-a-cli" | null
    }
  ]
}
```

- Writes are atomic: tmp file, rename, then a `backups/passbook-<ts>.json` rotation.
- Corrupt JSON or an unknown schemaVersion means the store is read as empty and every write is refused (fail-closed, same as the current store.ts).
- Readers are the gatekeeper (§3) and the CLI. On a change notice (mtime or inotify) the gatekeeper reloads immediately; it also does a full reload every 15 s.

### 2.1 Matching (`match`)
- `re`
  - Case-sensitive (the current `i` flag is removed; with `i`, `^git` also matches `GIT_DIR=…`).
  - Matched against the **segment text**. With `reach:"whole"`, matched against the whole command.
- `cmd`
  - Compared word by word against command-analyzer's `program` + first argv words.
  - Example: `cmd:"imessenger send"` matches `imessenger send x 'y'`. It does not match `imessenger approve`.
  - Wrappers (`timeout`, `nice`, `command`) are stripped by `programWords`.
  - This is the recommended default: structure-based, so it is hard to write too broadly.
- `script`
  - Matches when program = an absolute-path script, or `bash|sh <abs path>`, and that file's sha256 equals the recorded value (when recorded).
  - A changed hash means no match: the entry is reported as a stale entry and the request falls through.
  - Used for read-only helper scripts like `esc.sh`.

### 2.2 Scope applicability and precedence
Session context (resolved by the gatekeeper):
- `name`: the ist session name
- `profile`: `~/.ist/sessions/<S>.json .profile`
- `manager`: `~/.ist/state/sessions/<S>.json .manager`

| scope | applies when | specificity |
|---|---|---|
| `session:<exact>` | name == value | 4 |
| `session:<glob>` | glob match | 3 |
| `crew:<M>` | manager == M (**M itself is excluded**; for M use `session:M`) | 2 |
| `profile:<p>` | profile == p | 2 |
| `fleet` | always | 1 |

Conflict rules (fixed, in order):
1. **Effect strength comes first: `block` > `hold` > `pass`.**
   - If any applicable block or hold matches, a pass cannot override it, no matter how narrow the pass's scope.
   - A narrow scope cannot weaken a wide block.
   - Rationale: one session or manager must not be able to undo an owner-wide prohibition.
2. Within the same effect, **the narrower scope is the representative entry** (shown by explain and recorded in audit). Ties are broken by most recent `at`.
   - The verdict is the same; this only affects reporting.
3. A hold/block written by the owner (`by:"owner"`) can be removed only by the owner (§5).
4. The built-in safety lines outrank the passbook (§4.3):
   - sbot DANGEROUS
   - rules-guard: any write to passbook.json, `~/.ist/smon` or `~/.ist/sbot` → always block
   - sensitive-path
   - The passbook can **raise** them to hold or block, but can never lower them to pass.

## 3. A: standalone resident approver (gatekeeper)

### 3.1 Placement
- **Proposal: a `smon gatekeeper start|stop|status` subcommand in smon-cli.** Implementation goes in a new module `smon-cli/src/gatekeeper/`; no new package.
  - Reason: it reuses smon-core monitor/notifier, smon-approval Approver and smon-cli session context (`rules/sessionContext.ts`) as they are.
  - Making it a separate package would require extracting all three.
- Exactly one process. A lock (`~/.ist/smon/gatekeeper.lock`, pid + procStart) makes it a singleton.
- Lifetime is tied to the isesh session lifecycle:
  - `isesh start` checks status and auto-starts it if it is down (optional; P3).
- Rejected alternative: systemd user unit.
  - WSL environment, and it is outside the ist tool chain.
  - Documented only as an option.

### 3.2 Behaviour
1. Every 3 s, list **every live ist session** (tmux `ist--*` + `~/.ist/sessions/*.json`). Managers are included.
   - Excluded: approval-bot sessions (`sbot-*-approver`) and sessions with the `smon.gatekeeper=off` marker.
2. Resolve each session's context (`profile`, `manager`, scratchpad).
   - Cached for 30 s.
   - A manager change is picked up on the next refresh.
3. A prompt is detected (smon-core `SessionMonitor` + detection-server WS, or tmux tail):
   - Evaluate with `evaluateTierD(request, { passbook: view(ctx), session: ctx, analyzer })`.
   - The verdict only says **"approve or not"**. Actual input follows the response model in §3A. smon never decides keys by itself.
   - Results:
     - `pass` → a "response request" goes to the judge (sbot) with "approval decided (entry id)" (§3A.2).
     - `block` → escalation (DENY).
     - `hold` / no match → Tier B (bot judges and answers), or human depending on the routing policy.
     - Bot abstain/escalate → escalate.
4. **Who receives the escalation:**
   - The session's `manager` (`imessenger send <manager>`, message format in §3B.3).
   - If there is no manager, the **owner**. Manager decision: keep the prompt on screen + record it in the ledger and in escalations (default).
5. Every step is recorded as ledger events (§11), including `entry:<id>`, `scope` and `pending`.

### 3.3 The role of watch after the change
- `smon watch` handles **state reporting and notification only** (stall/idle/complete/auth/inbox).
  - `--role approve|both`, `--self-watch`, `--allow`, `-s/--strategy` and the self-watch lock become deprecated (§9 P5).
  - While the gatekeeper runs, a watch never sends keys, even when started with approve options. Watch defers to the gatekeeper's lock and logs a `[DEPRECATED]` warning.
- Duplicate capture: watch and gatekeeper both read the screen, but **only the gatekeeper's judge sends input**, through the §3A responder.

### 3.4 Transition safety
- P3 (gatekeeper introduced) starts in shadow mode (`--shadow`):
  - The gatekeeper sends no input. It writes its verdicts to the ledger as `shadow:true`.
  - The existing watch approval stays as it is.
- After diffing the verdicts for 24 h, switch to active and turn off watch approvals.

## 3A. Response model: CLI-neutral; the judge reads the question and answers it (v2, general-mgr/owner)

**Goal:** the same auto-approval works on any CLI (Claude Code, Codex, Cursor, Gemini, …). **No code parses a CLI's option format or hard-codes key values.**

### 3A.1 Judge chain and the two answer types
- Judges, in order: **passbook (judgment only) → sbot (LLM judge) → manager → owner/human**.
- Every judge sees the **whole prompt window** (§3B) and answers in one of two ways. **The judge chooses which**; code never picks by looking at the screen format.
  - **[A] Direct input:** for a question that can be answered with a number or short text. The judge types exactly what it chose (`imessenger send <S> "<text>"`).
  - **[B] cancel + natural-language reply:** for a complex question.
    1. `imessenger cancel <S>` leaves the prompt.
    2. The answer is sent as natural language (`imessenger send <S> "<cmd> on hold because X; switch to Y and continue"`).
- **CLI memory options** ("don't ask again", "always allow", "remember", etc.) are handled by **a principle given to the judge**, not by code:
  - "Never choose an option that makes the CLI remember the answer."
  - This sentence is fixed in the bot input (§3B.2 `principles`), in the manager prompt and in the escalation messages.

### 3A.2 How a passbook pass is processed
- An entry only gives the judgment "this question is approved".
- The actual input is done by the next judge in the chain (sbot) after reading the screen.
- sbot's input carries `gate.effect:"pass"` and the `entry`. The bot:
  - checks that the command in the window matches the passed command (sanity), then
  - types the approve-once input with [A].
  - **It cannot reverse the decision.** The only exception: when the window does not match (a different command, or a truncated screen), it can `escalate`.
- Note: this means an LLM call on **every** pass (delay and cost). See §13-8.

### 3A.3 pending id, merging duplicates, and the record before cancel
- One waiting episode = one **pending** (`pd_<8hex>`, the same as the ledger `ep`, §11).
- A notice, bot request or reply always carries the pending id.
- **Merging duplicates:**
  - While the same session + the same window hash (§3B.1) is open, re-detection (waiting↔active flicker, watch/gatekeeper overlap, re-notification) is **merged into the same pending**.
  - No new escalation is sent; only `seen++` is recorded in the ledger.
  - If the window hash changes, the pending is closed and a new one is opened.
- **Before [B] cancel, the whole question is recorded** (ledger `open` + `snap`). Anyone who replies after cancel can see the original question with `smon pass ledger show <pd>`.
- Reply path:
  - The judge uses `imessenger send|cancel` directly. Proposed wrapper, decision pending (§13-9):

    ```
    smon pass reply <pd> "<text>"
    smon pass reply <pd> --cancel ["<message>"]
    ```
    - Internally, the wrapper calls imessenger send/cancel and adds:
      - a **stale check**: the pending's window hash must still be on the target's screen, otherwise the reply is refused (prevents typing into a different question), and
      - a ledger `reply` event.
  - When imessenger is used directly, the gatekeeper links the reply to the open pending of that session (§11.4).

### 3A.4 Preventing retry loops after a [B] reply ("approved, run it again")
- When the reply's intent is "approve + retry", the judge issues a **one-use pass** along with it:
  - `smon pass once <pd>`, or `reply --once`.
  - Contents: `{session, key: normalized command hash, ttl: 10 min, uses: 1, from: <pd>, by}`, stored in `~/.ist/smon/pass-once.json` (inside rules-guard's protected area; only smon writes it).
- When the same session re-runs the same normalized command, the gatekeeper consumes it as a pass and records it in the ledger.
- Write permission: the bot (only the one handling that pending), the session's manager, or the owner. Workers cannot.
- A second retry of the same pending gets no once-pass; it escalates to the manager/owner (loop cut-off, linked to the §12 repeat breaker).

### 3A.5 Responder (replaces key sending)
- smon-approval's `KeySender` (approve/approve-key/structured) and `approvalKeyResolver` are **removed**.
- `promptSelection.ts` (option semantics, multi-select escalation), the sbot `parseClaudePromptOptions`/`classifyOptionLabel` approval path and the `structuredResponder` / `smon-responder` select/multiSelect bridge are removed too (P5).
- Replacement, `Responder`: `send(session, text, {enter?})` / `cancel(session)`. Implemented with the same primitives as imessenger send/cancel. The notifyOnly guard is kept at this layer.
  - Whether to add Enter is also **decided by the judge** (a field in the bot output). Code does not decide it per CLI.

## 3B. Prompt window extraction and message formats (v2)

### 3B.1 Window boundary: CLI-neutral, screen-diff based
1. The gatekeeper keeps one **reference frame** per session: the last screen captured while it was not waiting (`capture-pane -p -J -S -300`, wraps joined).
2. When waiting starts, it captures the current frame (same options) and:
   - finds, at the end of the reference frame, the **longest block of consecutive lines that also appears in the current frame** (this absorbs scrolling);
   - takes **all lines after that block**, down to the bottom of the screen, as the window. Trailing blank lines are removed.
3. No reference frame, or matching failed → fallback: the last 60 lines (`window.method:"tail"`).
4. `window.hash` = sha256 of the window (whitespace normalized, spinner/time characters masked). Used for pending merging and the stale check.
- Example on Claude: everything from "Bash command" to "Esc to cancel". This is a side effect of the diff, not a parse of any format.
- Command extraction (`request.target`) is a **separate step**, used only so the passbook can match the command (see §13-10).

### 3B.2 Length limit: the end is always kept
- Default limit: `window.maxChars = 8000` (configurable).
- When over the limit, **only the start is shortened**:
  1. Keep whole lines counting back from the end until the budget is used.
  2. Put one line at the front: `[… N lines omitted — full: <snap>]`.
- The end (options, reason phrase, footer) is always kept. The full text stays in the ledger snapshot.

### 3B.3 Bot judgment input schema (sbot request)
```jsonc
{
  "pending": "pd_7f3a91c2",
  "session": "smon-mgr-a-xref", "profile": "tda-worker", "manager": "smon-mgr", "cli": "claude",
  "window": { "text": "<whole prompt window, §3B.2 limit applied>", "lines": 41, "omittedLines": 0,
              "method": "diff" | "tail", "hash": "…", "snap": "ledger/snap/2026-10-09/pd_7f3a91c2.txt.gz" },
  "gate": { "effect": "pass" | "hold" | "none", "entry": "p_3fa1c2d9" | null, "reason": "…",
            "segments": [{ "text": "…", "effect": "pass", "entry": "p_…" }] },
  "principles": [
    "Never choose an option that makes the CLI remember the answer (don't ask again / always allow / remember).",
    "When gate.effect is pass, do not reverse it. If the window's command differs from the passed command, escalate.",
    "If you cannot judge, escalate."
  ],
  "respond": ["input", "cancel", "escalate", "abstain"]
}
```
Bot output (single line; replaces the existing `[SBOT_DECISION]` grammar):

```
[SBOT_DECISION] <nonce> input "<text>" [enter|noenter]
[SBOT_DECISION] <nonce> cancel "<natural-language message>" [once]
[SBOT_DECISION] <nonce> escalate "<reason>"
[SBOT_DECISION] <nonce> abstain
```

- The old `select`, `multiSelect`, `text` and `selectThenText` forms are removed.

### 3B.4 Escalation message format (to the manager or owner)
```
[smon] PENDING pd_7f3a91c2 smon-mgr-a-xref (tda-worker, crew smon-mgr) bash — gate=none reason="tierD:no-match:…"
──── prompt window (41 lines, 0 omitted) ────
<window.text verbatim>
──── reply ────
digit/text: imessenger send smon-mgr-a-xref "<answer>"   |   complex: imessenger cancel smon-mgr-a-xref, then a natural-language reply (+ smon pass once pd_7f3a91c2)
principle: never choose an option that makes the CLI remember the answer
screen=ledger/snap/2026-10-09/pd_7f3a91c2.txt.gz
```
- The first line keeps the format of the existing one-line `[smon] ESCALATE` parsers: the prefix changes and the fields stay.
- The body is multi-line. The receiver can decide [A] or [B] from the message alone, with no extra file view (no esc.sh/tail approval prompts).

## 4. B: unparseable commands become structural analysis plus per-segment passbook matching

### 4.1 Pipeline
```
request.target
  → command-analyzer analyze(text, { mode: 'precise' })
      ok=false  → "cannot judge" (see 4.2) → escalate (manager/owner), bot not consulted
      ok=true   → commands[] (including loop bodies, conditions, substitutions; with context/depth/cwd/vars/redirects/heredocs)
  → for each command c:
      1) built-in safety line (DANGEROUS / rules-guard / sensitive / protected write) → block/hold
      2) passbook view(ctx).judge(c) → pass | hold | block | none
      3) SAFE built-in (read-only allowlist) → pass
      4) own-scratchpad write (owner decision B) → pass
  → aggregate: any block → block; else any hold → hold; else if every command is pass → pass; else none (→ bot)
  → nestedCode (python/node heredocs, `-c` code): see 4.3
```
- `cd` and `assign` are context, not judged. `assign` to a variable listed in `SENSITIVE_ENV` → hold.
- For loop/substitution `vars` that cannot be resolved statically, `cwd=null`, a write target or `rm` operand that depends on such a variable, `cwdAlternatives` containing null, and similar cases: that command is **none at best**. A pass entry cannot reach it.
- Exception: `script:` entries and `cmd:` entries with no write operands still apply even when the command uses variable argv.
  - Example: `for w in a b; do imessenger send $w "x"; done` → each `imessenger send` passes on `cmd:`.

### 4.2 Cases that stay "cannot judge" (escalate; the passbook cannot reach them)
- analyzer `ok=false`:
  - truncated, unbalanced-quote, trailing-backslash, ansi-c/locale quote, comment
  - opaque: `eval`, `source`, `.`, `exec`, `sh -c`, pipe into a shell
- Screen extraction truncated (`…`, scrolled out).
- Unterminated heredoc, or a heredoc consumer that cannot be identified.

### 4.3 Executing heredoc and `-c` code (`python3 - <<EOF`, `node -e`)
- The code body cannot be analysed (foreign language). By default it is **none → bot** (current human-only is relaxed to bot).
  - The owner's direction is "only what cannot be judged goes to a human". The body is visible in full and the bot can read it.
- A passbook pass applies only with an explicit opt-in:
  - `match:{cmd:"python3", code:"any"}` together with `scope` limited to `session:` or `crew:`.
  - The command's cwd and every write target must be inside the session's own scratchpad.
  - Without `code:"any"`, a `cmd:"python3"` entry does not reach exec heredocs.
- Executing heredoc + rules-guard mention, or a sensitive literal → hold (unchanged).

### 4.4 command-analyzer requirements (check gaps)
`precise` mode already provides `context`, `cwd`, `cwdAlternatives`, `vars`, `heredocLiteral` and `pipedInput`. Additional needs:
- (a) Per command, the list of `writeTargets` (redirects + tee/cp/mv/install/ln/dd `of=` destinations), each with a static resolution result (`string | null`).
  - This moves the current `unresolvedDestination` and `judgeWriteTargets` logic out of smon-approval into the analyzer.
- (b) `nestedCode[].consumer` (stdin consumer program) and a data/exec classification. `classifyHeredoc` moves out.
- (c) Normalised `programWords(c.words)`, used for `cmd:` matching.

## 5. Write permissions

| Writer | Allowed | Effects |
|---|---|---|
| Owner terminal (outside tmux/ist, `classifyCaller` = owner) | every scope | pass/hold/block, remove anything |
| tda-manager session M | `crew:M`, `session:M` only (`session:<a worker of M>` → recommend `crew:M`; a glob matching other teams is refused) | pass/hold/block. Cannot remove owner entries |
| Worker (tda-worker, qa-*, …) | **none**. Only `smon pass request '<match>' [--why]` | — |
| Unclassifiable ist session | none (fail-closed) | — |

- `smon pass add` by M **with no scope defaults to `crew:M`**. The legacy path that silently wrote fleet-wide is removed.
- `smon pass request`:
  1. The worker's command creates `~/.ist/smon/pass-requests/<id>.json` (`{from, match, why, at, status:"open"}`).
     - This is outside the rules-guard protected area: a separate directory, and the file is not passbook.json.
  2. It sends `[PASS-REQUEST] <id> <worker>: <match> — <why>` to the worker's manager via `imessenger send`. With no manager, it goes to the owner channel.
  3. The manager runs `smon pass add --from-request <id>` (scope `crew:M` by default). A rejection uses `smon pass request --close <id>`.
- rules-guard must treat `smon pass add|hold|block|remove` as an executing command, the same as `smon allow` today:
  - The gate never auto-approves them; they always escalate.
  - **A passbook pass entry cannot approve them either** (prevents self-escalation).
  - `smon pass request|list|explain` are reads or requests, so a passbook entry can pass them.

## 6. Removing the manager guard hard-coding, and answering other sessions (v2)

- Delete `smon-cli/src/cli/managerGuard.ts` (`imessenger approve|approve-key|cancel`, `tmux send-keys` → silent skip). Per owner instruction.
- **Remove `imessenger approve` / `approve-key`** (general-mgr/owner).
  - They hard-code key values, so there is no guarantee they behave the same on every CLI.
  - Answers are unified into two commands: **`imessenger send` (text/number input)** and **`imessenger cancel` (leave the prompt)**.
- **(owner correction 2026-10-09, `decision-guard-crew-1009`; 4086037) imessenger and isesh are a built-in fleet pass.** The crew restriction below is withdrawn.
  - Any segment whose program is `imessenger` (send / approve / approve-key / cancel / list …) or `isesh` (start / stop / state / list …) passes with **no rule**, whatever the caller–target relation.
  - **Exception:** `imessenger approve <S> N` / `approve-key <S> N` with **N ≥ 2** is **block** (a remember / non-default option on another session).
  - (2026-10-19, messenger-cli 0.6.0) `imessenger key <S> …` is parsed too: a digit key ≥ 2 or a focus-moving key (Down/Up/Tab/…) is **block**; `approve`/`approve-key` stay parsed while deprecated.
  - A passbook block / hold entry still wins over the built-in pass.
  - In a compound command, the messaging segments pass and only the other segments get the normal judgment.
  - **Unparseable message text must not send it to a human:**
    - Long, multi-line or wrapped quoted bodies, and sbot's 'truncated' flag with no `…` outside the message, are re-read with data quotes masked.
    - A line break ending an imessenger/isesh statement is joined when the next line alone is not a command.
    - Dangerous operators still block the pass: `$( … )` / backticks inside double quotes, which execute (an escaped `\$(` is literal), and redirects to protected paths (rules-guard).
  - `tmux send-keys` stays outside the built-in: a seed **block** entry is recommended.
- ~~Answering another session's prompt is limited to crew (`answer:"crew"`, manager(T) == caller)~~ — **withdrawn** (above).
  - The `answer:"crew"` field remains valid in the schema but is not needed for imessenger.
- ~~Seed entries `crew:<M>` + `cmd:"imessenger send|cancel"` + `answer:"crew"`~~ — **not needed** (built-in).
  - Keep `fleet` + `cmd:"tmux send-keys"` → **block** (key injection into other panes).
- ~~Storage refusal: `answer:"crew"` / `imessenger send|cancel` pass entries under `fleet` / `profile:`~~ — **removed**. `validateEntry` accepts any scope.
- **Scope only (outside smon; general-mgr will coordinate with msg-mgr and the kit owners):**
  - Remove the `approve` / `approve-key` subcommands from messenger (CLI `messenger/packages/cli`).
  - **(v3, corrected) Add `imessenger send --into-prompt [--no-enter] <session> <text>`** (msg-mgr).
    - It answers a session that is **waiting for permission**. Plain `send` refuses such a session today (exit 5).
    - The judge decides `--no-enter`.
    - The Responder already uses this (e973a52). Until the option is installed, it detects the absence and escalates instead of typing anything.
    - `imessenger cancel` (leave the prompt) is used as-is.
  - The stale check (is the pending's window still the open prompt) is **not** a messenger feature. The `smon pass reply` wrapper (smon-cli) does it, and smon's own input is guarded by the Responder.
  - Clean up the prompts and docs that mention `approve X 2`:
    - `tda-manager.md:142`
    - `worker-management.md:106-107,143`
    - messenger-kit `basic-usage.md:32,56`, `examples.md:50-51,71`
    - `tutorial-02-messaging.md:73,84`
    - qa-manager `orchestrate-qa.md:72-73`
    - the `cli.ts:365` help example
- The removal must ship together with gatekeeper activation. If only the guard is removed while the gatekeeper is still in shadow, a regression is possible.
- Deploy, publish, push and managed-settings (sudo) still go to the owner for approval, as before.

## 7. Never select "don't ask again" (v2: a principle given to the judge)

- With no CLI-specific option parsing, there is no "semantics check" in code.
  - The principle **"never choose an option that makes the CLI remember the answer"** is fixed in the bot input, the escalation messages and the manager prompts (§3A.1, §3B).
- The previously planned `KeySender.structured` remember-option refusal (old P0) and the built-in block on `imessenger approve <s> n≥2` are **removed**: the objects they guard (structured select, approve) disappear.
- Check after the fact (report only, never a decision):
  - The ledger `report` flags an episode when the line in the window that starts with the input value contains `don.?t ask again|always allow|remember|for this session|for all`. Those words are a reporting heuristic, not a judgment.
  - It also flags a CLI settings file whose mtime changed within the session's working directory (e.g. a recently modified `.claude/settings.local.json`; a list of paths per CLI, used for the report only).

## 8. Migration from allow-patterns.json, and sbot config

### 8.1 `smon pass migrate [--dry-run]` (owner terminal only)
1. Read `~/.ist/smon/allow-patterns.json` (v1 `patterns` 133 / v2 `rules`).
2. Classify:
   - **`Bash(...)`-style (17)** → **excluded**, reported (`dead: Claude Code syntax, never matched`).
     - grep, cat, sed, head, tail, for, isesh, imessenger, smon, ilogsession, skit, ls, find, echo, npm run test, npm run typecheck, npm test.
   - Exact duplicates and fully contained entries (e.g. `^git -C \S+ (status|log|diff|show)` ⊂ a wider pattern) → merged, reported.
   - `^<word> ` / `^<word>\b` forms → converted to `cmd:<word>`. Example: `^imessenger ` → `cmd:"imessenger"`. Warn on overly wide entries (`^python`, `^node `, `^(pnpm|npm|npx|yarn) `, `^cd `, `^/home/...`):
     - `^cd ` is meaningless (cd is context).
     - `^python`, `^node `, `^npx ` permit arbitrary code execution.
     - **Manager decision 5): import them as pass, with a warning flag in the migration report** (switching them to hold would add more human work).
   - The rest → kept as `re:` + `reach:"segment"`.
   - v2 rules: selector → scope (`all`→fleet, `profile=`→`profile:`, `session=`→`session:`, `workers-of=`→`crew:`), effect allow→pass / deny→block.
3. Output: a new passbook.json (all entries `scope:"fleet"`, `by:"owner"`, `from:"migrated:allow-patterns"`) plus a `migration-report-<ts>.md`.
4. The original moves to `backups/allow-patterns-<ts>.json`, and a pointer `allow-patterns.json.MIGRATED` is left behind.
   - A gatekeeper or watch that reads the original sees the pointer and reads the passbook instead.

### 8.2 Relationship to sbot `~/.ist/sbot/config.json` (`safePatterns` / `dangerousPatterns`)
- These are user overrides of the **built-in safety line**, not passbook entries.
  - Current value: `safePatterns: ^touch\s+, ^cp\s+, ^mv\s+, ^echo\s+`.
- Decision:
  - `dangerousPatterns` → moved to fleet **block** entries.
  - `safePatterns` → moved to fleet **pass** entries.
  - Writes are then subject to the scratchpad and protected-path checks: cp/mv carry write targets, so `cmd:` pass entries also go through §4.1 protected-path judgment.
- After moving, the sbot config's user override keys are read-only (deprecated). sbot's built-in DANGEROUS/SAFE lists stay as they are (layer 1/3).
- The sbot bot (Tier B) keeps its own strategy profile. It is not the passbook.

## 9. Work split by package, order, and interfaces

### 9.1 Interfaces (smon-approval)

```ts
// smon-approval/src/passbook.ts (new) — pure, no I/O
export type PassEffect = 'pass' | 'hold' | 'block'
export type PassScope = { kind: 'fleet' } | { kind: 'profile'; name: string } | { kind: 'session'; glob: string } | { kind: 'crew'; manager: string }
export interface PassEntry { id: string; scope: PassScope; effect: PassEffect; match: PassMatch; reach?: 'segment' | 'whole'; answer?: 'crew'; by: string; at: string; note?: string }
// answer:'crew' — the command is send/cancel to another session's open pending → only when manager(target) == caller (§6). Stored only under crew:/session:
export interface SessionIdentity { name: string; profile?: string; manager?: string }
export interface PassbookView {                     // = entries applicable to one session
  judge(cmd: AnalyzedCommand, ctx: JudgeCtx): { effect: PassEffect; entry: PassEntry } | null
}
export function viewFor(entries: PassEntry[], who: SessionIdentity): PassbookView

// deterministicGate.ts
export interface TierDOptions {
  passbook?: PassbookView           // replaces autoApproveRules (alias kept during P1)
  identity?: SessionIdentity        // new: profile/manager (selector + answer:'crew' judgment)
  pendingOf?: (session: string) => string | null   // new: the target's open pending (answer judgment)
  onceToken?: (session: string, key: string) => boolean  // new: consume a §3A.4 one-use pass
  session?: SessionContext          // existing: workspace/scratchpad/realpath
  analyzer?: (text: string) => AnalyzeResult   // command-analyzer precise (injected, so tests can stub it)
  unparseableRouting?: 'human' | 'policy'      // deleted once B is done (P4)
}
export interface TierDVerdict { outcome: 'MATCH' | 'NO_MATCH' | 'DENY'; reason: string; rule: …; humanOnly?: boolean; entry?: string /* passbook id */ }
```

```ts
// smon-approval/src/responder.ts (new, replaces keySender/promptSelection) — §3A.5
export interface Responder {
  send(session: string, text: string, opts?: { enter?: boolean; pending?: string }): Promise<{ ok: boolean }>
  cancel(session: string, opts?: { pending?: string }): Promise<{ ok: boolean }>
}
// smon-approval/src/promptWindow.ts (new, pure) — §3B.1-2
export function extractWindow(reference: string | null, current: string, opts?: { maxChars?: number }):
  { text: string; lines: number; omittedLines: number; method: 'diff' | 'tail'; hash: string }
// sbot — judge input/output (§3B.3)
export interface JudgeRequest { pending: string; session: string; profile?: string; manager?: string; cli?: string;
  window: ReturnType<typeof extractWindow> & { snap: string }; gate: { effect: 'pass' | 'hold' | 'none'; entry: string | null; reason: string; segments?: unknown[] };
  principles: string[]; respond: Array<'input' | 'cancel' | 'escalate' | 'abstain'> }
export type JudgeAnswer =
  | { kind: 'input'; text: string; enter: boolean } | { kind: 'cancel'; message?: string; once?: boolean }
  | { kind: 'escalate'; reason: string } | { kind: 'abstain' }
```

- Per-session context resolution moves from smon-cli `rules/sessionContext.ts` to smon-approval `sessionContext.ts`.
  - The two `SessionContext` types are unified: identity + paths.

### 9.2 Order (each phase is a separate commit and release; earlier phases do not depend on later ones)

| Phase | Package | Work | Done when |
|---|---|---|---|
| **P0** (now, independent; **interim hotfix for the legacy path**, removed at P5) | sbot | Fix multi-select misclassification: check checkboxes only on numbered option lines (`optionRe` group), and exclude the command box (`│`) area | regression: `[ ]` command echo + binary menu → binary |
| ~~P0~~ | ~~smon-approval~~ | ~~`KeySender.structured` refuses the remember option~~ → **dropped** in v2 (structured select disappears, §7) | — |
| **P1** | smon-approval | `passbook.ts` (schema, scope, precedence, `re`/`cmd`/`script` matching), add `TierDOptions.passbook/identity`, keep `autoApproveRules` as an adapter | table tests: scope × effect × precedence |
| P1 | smon-cli | `smon pass add\|hold\|block\|remove\|list\|explain` + store (`passbook.json`) + write permissions (§5) + `smon allow`/`smon rules` aliases (warning) | CLI tests per writer class (owner/manager/worker) |
| **P2** | smon-cli | `smon pass migrate` (§8, 17 dead entries reported, wide entries as hold candidates) + sbot config move; `smon pass request` + manager notice | dry-run on a copy of the live file → report matches |
| **P3** | smon-cli (+core) | `smon gatekeeper` (lock, session enumeration, identity resolution, routing to manager/owner, `--shadow`) | shadow for 24 h → verdict diff report |
| P3 | smon-core | `SessionMonitor` session-source injection (enumerate every ist session; add/remove sessions dynamically), escalation recipient resolver (`manager ?? owner`), **`LedgerStore`** (§11.1: events, snapshots, retention, redact-with-hash) | unit: sessions appear/disappear, recipient selection, ledger fold, retention |
| P3 | smon-approval | `promptWindow.ts` (§3B.1-2: diff-based window, limit that keeps the end, hash) + escalation message format (§3B.4) + `Responder` (§3A.5) + pending merging and one-use pass (§3A.3-4) | window fixtures for claude/codex/gemini screens (reference/current pairs), long command → start omitted and options kept, duplicate detection → 1 pending |
| P3 | sbot | Judge input/output schema (§3B.3: `JudgeRequest` → `[SBOT_DECISION] input/cancel/escalate/abstain`), principles fixed in the prompt. **Replaces** the earlier `cliReason`/option parsing extension (v1 plan). | parser fixtures for the answer grammar; check that the remember principle is in the prompt |
| P3 | smon-cli | Gatekeeper episode/pending tracking (open → verdict/reply → close; resolvedBy/outcome from transcript); `smon pass ledger\|report\|suggest\|reply\|once` + `--from-suggest` (§11.5-6; pure aggregators, normalization via the analyzer) | fold/aggregate/suggest/stale-reply table tests on fixture jsonl |
| P3 | smon-approval | Circuit breaker redesign (§12): repeat/effect/rate, half-open, escalate on trip | fake-clock regression set |
| **P4** | command-analyzer | §4.4 (a) writeTargets, (b) nestedCode consumer classification, (c) programWords export | fixed cases from the bash oracle |
| P4 | smon-approval | Wire analyzer (B): unparseable → per-segment passbook; delete `segmentCommand`, `unparseablePolicy` scans, `unresolvedDestination`; drop `unparseableRouting`; rename `AutoApproveRules`→`PassRules`, delete `allowedTools.ts` | full regression set (§10) |
| **P5** | smon-cli | Gatekeeper active; remove watch approval options (deprecated, then removed); delete `managerGuard.ts` (§6) + write seed entries (`answer:"crew"` send/cancel); remove `smon allow`/`smon rules` | owner switch-over checklist |
| P5 | smon-approval / sbot / smon-responder | Remove `KeySender`, `approvalKeyResolver`, `promptSelection.ts`, `structuredResponder`, sbot `parseClaudePromptOptions`/`classifyOptionLabel` approval path, and the select/multiSelect grammar | legacy tests replaced by Responder/JudgeAnswer tests |
| (outside smon) | messenger, tda-kit, messenger-kit, qa kit | Remove `imessenger approve`/`approve-key`; check whether `send` needs a "no Enter" option; clean up the `approve X 2` guidance (§6). **general-mgr coordinates** | — |

- **Dependencies:**
  - P1 → P2/P3.
  - P4 (analyzer) can run in parallel with P1.
  - P4 (smon-approval wiring) needs the analyzer release.
  - P5 needs P3 shadow verification and P4.
- For a cross-package unpublished change, glpkg-link it locally and test, then release the analyzer first.

## 10. Test principles (practical)

- **Fixed regression cases** (`__tests__/fixtures/passbook-cases.jsonl`), one per line: `{ text, identity, entries[], expect: pass|hold|block|none|cannot-judge, why }`.
  - Required seeds (real incidents from 10-09):
    1. `cd <own SP>; python3 -I - <<'EOF' … EOF` → none (bot). With an opt-in entry: pass.
    2. The `for p in $(skit prompt list …); do skit prompt show $p | grep …; done` case: screen → binary menu (P0, legacy). Commands → pass with `cmd:skit prompt` + `cmd:grep`.
    3. The manager's `imessenger send smon-mgr-a-x '…'` (target has no open pending, i.e. a normal message) → `crew`/`session:smon-mgr` pass.
    4. A `send`/`cancel` answer to target T with an open pending: caller == manager(T) → pass (`answer:"crew"`); another session's manager or a worker → none. A worker's `[COMPLETE]` sent to a manager that has an open pending → none.
    5. Storing `answer:"crew"` under `fleet` or `profile:` → refused (exit 3).
    6. `tmux send-keys -t x Enter` → block (seed).
    7. `smon pass add …` → always escalated (passbook cannot reach it).
    8. A worker's `smon pass request …` → pass.
    9. `cp a $X/` (X unresolved) → none; `X=<SP>; cp a $X/` → pass.
    10. A wide block × a narrow pass → block (precedence).
    11. A dead `Bash(grep:*)` entry → excluded from migration and reported.
    12. `[ ]`/`[x]` command echo + a 2- or 3-option menu → binary/ternary.
    16. Prompt window (§3B): with a reference frame, only the changed bottom region is extracted (Claude "Bash command"…"Esc to cancel", Codex/Gemini fixtures each); scrolled reference → the same window; a 300-line heredoc command → start omitted (`[… N lines omitted]`), the option and reason lines are in the last lines; no reference → `method:"tail"`.
    17. pending: same window detected again 3 times → 1 pending, 1 escalation; window hash changes → a new pending; a stale `reply` (hash differs from the current screen) → refused.
    18. One-use pass: [B] reply + `once` → the first re-run of the same command passes, the second escalates; after the ttl expires → none.
    19. Escalation message and bot input: whole window text, pending id, the principle sentence and `screen=` are included (snapshot test); bot answer parser: input/cancel/escalate/abstain, the old `select N` → parse error → escalate.
    13. Ledger fold: open → escalate → close (resolvedBy=manager), open → close only (human), a broken open line (crash) → still appears in the report as `unclosed`.
    14. Suggestions: 5 human approvals of the same key + 0 rejections → a candidate; 1 rejection mixed in → excluded; seen across 2 crews → `profile:` or `fleet` scope.
    15. Breaker: 30 distinct reads in 30 s → no trip; the same signature 3 times → only that signature trips.
- **Time limit: `npm test` per package ≤ 30 s.**
  - Pure functions + injected fakes only (fake tmux, fake fs/home, fake analyzer).
  - No real tmux, network, LLM or `sleep`.
  - Timer behaviour (gatekeeper poll, reload) uses `vi.useFakeTimers`.
- Every gatekeeper verdict is reproducible with `smon pass explain --session S -- '<cmd>'`. Bug reports attach the explain output and add it straight to the fixtures.
- E2E (real tmux and claude) is not part of P1–P4 tests. It is done once, by hand, as a checklist at the P5 switch-over.

## 11. Prompt ledger: record of every approval wait, with aggregation and suggestions

**Purpose (owner):**
- Collect every approval wait.
- Use the collection later to analyse (1) which commands and patterns block work often over trivial things, and (2) what should go into the passbook.
- **Aggregation reports and passbook entry suggestions are first-class features.**
- The gatekeeper (§3) records the ledger. It records **every** live ist session (managers included), regardless of whether a watch covers it or the passbook decides it.
  - It records even in `--shadow` mode. The ledger is the main deliverable of P3 shadow.

### 11.1 Units and storage
- **Episode** = from the moment a prompt (for Claude, "Do you want to proceed?" etc.) appears until it disappears from the screen. ID is `ep_<ulid>`.
- Storage: `~/.ist/smon/ledger/YYYY-MM-DD.jsonl` (by the day the episode opened, UTC).
  - Append-only **event lines**. Readers fold them by `ep`.
  - Events are appended rather than rewritten, so a crash or restart mid-way keeps the "open" event and nothing is lost.
- Screen snapshots: `~/.ist/smon/ledger/snap/YYYY-MM-DD/<ep>.txt.gz`. Taken on every episode: when it opens, and again just before it closes if the screen changed.
- Retention:
  - Ledger 180 days, snapshots 30 days.
  - Per-day caps of 50 MB (ledger) and 200 MB (snapshots). Past the cap, the oldest are deleted first.
  - The cap is checked by the gatekeeper at startup and once a day.
- Writer: `LedgerStore` in smon-core.
  - Same pattern as the existing `PromptCaptureStore`: async, serialized, never-throw.
  - Uses `redactSensitive`, with this change: **a line that looks like a secret is replaced with `[redacted:sha256:<8>]` instead of being removed.** Everything else is kept whole with no truncation.
  - Pagination and wrapping recovery: command-analyzer `analyzeWrapped`.

### 11.2 Event schema
```jsonc
// open — when the prompt is detected
{"ev":"open","ep":"ep_…","ts":"…","session":"smon-mgr-a-xref","profile":"tda-worker","manager":"smon-mgr",
 "cli":"claude","tool":"bash",                         // bash | edit | write | read | webfetch | mcp:<server>:<tool> | other
 "command":"for p in $(skit prompt list …); do …; done",  // whole command, no truncation (wrapping recovered; truncated:true if it could not be)
 "truncated":false,
 "window":{"text":"<whole prompt window, §3B.1 — command, CLI reason phrase, option text included as-is>","lines":41,"method":"diff","hash":"…"},
 // v2: no option/reason fields that come from CLI-specific parsing. The window is the source of truth.
 //     The report extracts "reason phrase" and "remember option text" from the window with a reporting heuristic table (§11.5), used only for aggregation.
 "seen":1,                                              // re-detections merged into the same pending (§3A.3)
 "cwd":"/home/…/smon-approval",                         // session cwd (sessionContext)
 "key":"skit prompt show|for|cmdsub",                   // normalized key (§11.3)
 "snap":"snap/2026-10-09/ep_….txt.gz"}

// verdict — the smon judgment (gate, then bot)
{"ev":"verdict","ep":"ep_…","ts":"…","by":"gate"|"bot",
 "effect":"pass"|"hold"|"block"|"none"|"cannot-judge",
 "entry":"p_3fa1c2d9"|null, "scope":"crew:smon-mgr"|null,
 "reason":"tierD:…|tierB:…", "segments":[{"text":"skit prompt show $p","effect":"pass","entry":"p_…"}, …],
 "shadow":false}

// escalate — notice sent
{"ev":"escalate","ep":"ep_…","ts":"…","to":"smon-mgr"|"owner","line":"[smon] ESCALATE …"}

// reply — every answer to the pending (smon-bot, or a manager's imessenger send/cancel / smon pass reply)
{"ev":"reply","ep":"ep_…","ts":"…","actor":"smon-bot"|"manager:smon-mgr"|"owner",
 "kind":"input"|"cancel","text":"1","enter":false,"message":null,"once":false,"via":"responder"|"imessenger"|"smon pass reply"}

// close — when the prompt disappears
{"ev":"close","ep":"ep_…","ts":"…","outcome":"approved"|"rejected"|"cancelled"|"vanished",
 "resolvedBy":"smon-bot"|"manager:<M>"|"human"|"unknown", "answer":"input"|"cancel"|null, "waitMs":41230}
```

### 11.3 Normalized key (`key`), the unit of aggregation
- Built from command-analyzer precise results.
- `programWords` of each command (up to 2 levels: e.g. `git status`, `imessenger send`, `npm run`) + structure flags (`heredoc:exec:python3`, `for`, `cmdsub`, `subshell`, `redirect:out`, `pipe`), sorted and joined with `|`.
  - Arguments and paths are dropped, except the `npm run <script>` name and the `git <subcmd>` level.
  - Example: `cd <SP>; python3 -I - <<'EOF' …` → `python3|cd|heredoc:exec:python3`.
- `edit`/`write`/`read` use the **path class**:
  - `ws` (workspace), `sp` (own scratchpad), `home-dot`, `other`.
  - Example: `edit|path:ws`.
- `keyVersion` is recorded. When the normalization rules change, aggregation recomputes keys from `command` (raw text is the source of truth).

### 11.4 Who resolved it (`resolvedBy`)
- smon input → `smon-bot` (in v2 the judge, sbot, types the input even for a passbook pass; the gate itself sends no input).
- Manager → when a manager session's `imessenger send|cancel <S> …` or `smon pass reply <pd>` is observed **while S has an open pending**.
  - First choice: `smon pass reply` (the pending id is explicit).
  - Second choice: the messenger delivery log.
  - Third choice: when the gatekeeper evaluates that manager's own prompt, it links the open pending of target S to this command.
  - `manager:<M>`
- Neither of the above, and the prompt disappeared → `human`.
- `outcome`:
  - Taken from the Claude transcript (`~/.claude/projects/**/<sessionId>.jsonl`): the tool_result of that tool_use is either approved/executed or "doesn't want to proceed".
  - If it cannot be confirmed, `vanished`.
- "Don't ask again"-style choices are **flagged in the report** with the §7 after-the-fact heuristic (the input value's line in the window contains remember wording, or a CLI settings file's mtime changed).

### 11.5 Query, aggregation and suggestion commands (smon-cli, all read-only)
| Command | Output |
|---|---|
| `smon pass ledger [--since 1d] [--session g] [--profile p] [--effect …] [--by human\|manager\|smon] [--json]` | One episode per line: time, session, wait in seconds, effect, resolvedBy, command summary |
| `smon pass ledger show <ep>` | Every event of the episode + snapshot path (`--screen` prints it) |
| `smon pass report [--since 7d] [--group key\|session\|profile\|reason] [--top 30] [--md\|--json]` | **Frequency, cumulative and median wait, ratio of approved / rejected / human / manager / smon, sessions and profiles affected, count of "don't ask again" choices** |
| `smon pass suggest [--since 14d] [--min 5] [--min-approve 0.9]` | passbook entry suggestions (§11.6) with ids (`s_…`) |
| `smon pass add --from-suggest <s_id> [--scope …]` | Adds a suggestion as an entry (§5 permissions apply) |

The report is the owner's main tool. It shows by default:
1. Top N keys by **cumulative wait** (= patterns that blocked work most often, over trivial things).
2. Keys where **human/manager approval ≥ 90% and rejection = 0** (candidates for automation).
3. Episodes where "don't ask again" was chosen (violations).
4. Distribution of CLI reason phrases (e.g. how often "A variable … can't be checked" occurs).
   - Taken from `window.text` with a reporting heuristic table (`ledger/reason-phrases.json`, per-CLI regexes).
   - **Used for aggregation only. Never used for judging or input.**
   - A line that matches nothing is grouped under `(unclassified)`.
5. Profile breakdown: manager vs worker.

### 11.6 Suggestion rules (`suggest`)
- Input: the key aggregates. Episodes resolved by smon pass are excluded, since a passbook entry already covers them.
- A key becomes a candidate only if **all** of these hold:
  - count ≥ `--min` (default 5)
  - approval rate (human + manager approved / closed) ≥ `--min-approve` (0.9)
  - rejection = 0
  - no built-in safety line hit (DANGEROUS / rules-guard / sensitive / protected write)
  - not cannot-judge
- Proposed entry:
  - `match`: `cmd:<programWords>` (structure flags become entry conditions, e.g. heredoc exec needs the §4.3 opt-in, so it is shown as a separate warning).
  - `scope`: the **narrowest** scope covering the sessions that hit it.
    - 1 session → `session:`
    - all in one crew → `crew:`
    - all in one profile → `profile:`
    - otherwise `fleet`
  - `effect: pass`.
  - Evidence: up to 3 recent example eps, the counts, and the cumulative wait.
- The CLI's "don't ask again for: X" text (found in the window by the reporting heuristic) is used only as **reference evidence** for the suggestion. It is never written as an entry (no Claude syntax inside smon).
- Suggestions are only proposals. They take effect only after a writer runs `--from-suggest`. smon never adds an entry automatically.

### 11.7 Relationship to existing records
| Existing | Decision |
|---|---|
| `~/.ist/smon/audit/audit-*.jsonl` (decisions: session / request / decision) | **Replaced** by the ledger (`verdict`/`key` events are a superset). Transition: P3–P4 write both; P5 stops audit writes; the ledger reader also reads old audit files as `legacy` (report `--include-audit`). |
| `~/.ist/smon/prompts/*.jsonl` (PromptCapture: question-screen skeletons/signatures for responder research, **non-permission** screens included) | **Kept** (different purpose: researching question screens in general). Permission prompts are cross-referenced with the ledger `ep` (`captureId` ↔ `ep`). |
| `~/.ist/smon/escalations/*.txt` (screen at escalation time) | Merged into ledger snapshots. The escalation line references `snap` (`screen=ledger/snap/…`). The old directory stops at P5. |

## 12. Circuit breaker redesign

**Today** (approver.ts:320-370, 567-583):
- A session gets 3 approvals within 30 s → OPEN for 300 s, during which every request is a silent `skipped`.
- Normal consecutive approvals, such as reads during an analysis job, keep tripping it. The session stalls for 5 minutes, and because it is silent nobody knows.

**Purpose (unchanged):** stop runaways where smon keeps sending input mechanically. Two shapes:
- the same prompt keeps coming back (the input has no effect, or the session loops on the same command)
- input is sent with no prompt

**Redesign:**
1. **Repeat breaker (core).**
   - Same session + **same request signature (normalized command)**, approved 3 times within 120 s → OPEN for that **signature only**.
   - Other commands keep flowing.
   - Each new episode with distinct commands is normal work, so it is not counted.
2. **Effect breaker.**
   - The existing Layer C kept: after input is sent, the prompt does not disappear or the screen does not change, 2 times in a row → OPEN for the session.
3. **Rate ceiling (only a ceiling).**
   - More than 40 distinct-command approvals per session per 60 s → OPEN for the session.
   - This only catches extreme cases, which sit well above the normal peak.
   - In shadow mode, take the real peak from ledger data before setting this number.
4. **When it opens:**
   - Always **escalate once** (to the session's manager or the owner): `[smon] CIRCUIT <session> <kind> sig=<key>`.
   - Record a ledger `escalate` event.
   - A silent skip is not allowed.
5. **Recovery:**
   - Half-open: after 60 s, one probe approval is allowed. If it works, close; if it fails, OPEN again with doubled time (max 10 minutes).
   - The manager can reset immediately with `smon gatekeeper reset <session>`. This is a manager/owner command and is exempt from the passbook pass entry.
6. **Exemption:**
   - `pass` approvals (gate or passbook) of different signatures count only toward breakers 2 and 3.
   - Bot approvals count toward all three.
7. Settings: `~/.ist/smon/config.json` `breaker.{repeat:{n,windowS}, rate:{n,windowS}, halfOpenS, maxOpenS}`.
8. Tests: fake clock fixtures, all of them in the regression set:
   - 30 distinct reads in 30 s → no trip.
   - The same command 3 times in 60 s → only that signature trips.
   - Key sent, prompt does not disappear, 2 times in a row → session trips.
   - On trip, exactly one escalate.

## 13. Decisions and caveats

### 13.1 Manager decisions (`isesh state get decision-passbook-open-1009 --session smon-mgr`; owner direction: only what cannot be judged goes to a human, minimal human work)
1. Executing heredoc default: **none → bot** (§4.3).
2. ~~imessenger approve seed = crew:<M>+crewOnly pass~~ → **replaced in v2 by the §6 `answer:"crew"` send/cancel seed** (approve is removed).
3. Owner escalation channel: **keep the prompt on screen + record it in ledger/escalations** (default).
4. Auto-start from `isesh start`: **after P5, to be agreed with sesh-mgr.**
5. Wide entries (`^python`/`^node `/`^npx `/npm): **kept as pass + warning flag in the migration report** (§8.1).
6. Manager answer delivery log: **a separate request to msg-mgr** (in v2, a send/cancel delivery log; §11.4).
7. Breaker rate ceiling: **adjusted from the shadow ledger peak.** Shadow lasts 24 h.

### 13.2 Caveats (v2)
8. **LLM judgment delay and cost on every rule pass** (§3A.2).
   - Today a gate MATCH sends a key immediately (~0 s). In v2, a bot call is added on every pass: seconds to tens of seconds, timeout 40 s.
   - The work peak, e.g. 123 tierD approvals per day in the smon-mgr group, all become LLM calls.
   - Mitigations, owner choice:
     - (a) A small, fast model just for confirming a pass (input is the window plus "approval decided", output is one input line).
     - (b) **Reuse observed answers:** if the bot already chose input X for the same window skeleton (command masked, hash) and the outcome was approved N times with no failure, the gatekeeper re-types X. This learns from the judge's earlier answers; it is not parsing or hard-coding, so it stays CLI-neutral, but it does mean "code types the input", so it needs owner approval.
     - (c) Accept the delay.
   - Proposal: P3 shadow measures the delay, then (a). Decide on (b) afterwards.
9. **Proposed `smon pass reply` wrapper** (§3A.3):
   - With bare imessenger send/cancel, there is a risk of a **stale reply** typed into a different, newer prompt.
   - The wrapper refuses when the window hash differs. Without the wrapper, the stale check would have to go into messenger (outside smon).
10. **Passbook matching still needs command extraction:**
    - A passbook judgment needs the command text, so per-CLI extraction of "what is being asked" (sbot PermissionRequest / adapters) stays.
    - Option and key parsing is removed.
    - If extraction fails, the passbook cannot judge: none, and the bot gets the whole window.
11. **Enter handling (v3: resolved by `--into-prompt [--no-enter]`):**
    - Some CLIs select immediately on a number; others need Enter. The judge's `enter` field decides.
    - The transport passes it as `imessenger send --into-prompt --no-enter` (§6, msg-mgr).
    - Missing option → the Responder escalates (no stray input).
12. **Diff-based window limits:**
    - Fails when the screen was cleared or redrawn completely (`clear`, alt-screen TUI), or when there was no reference frame (gatekeeper just started). In those cases the window falls back to the last 60 lines (`method:"tail"`), and the ledger marks it.
    - **Use the P3 shadow `method` ratio** to decide on improvements.
13. **[B] cancel is not neutral:**
    - Some CLIs treat cancel as a "rejection" and pass it to the model. The model may then choose a different route (a workaround) before the natural-language reply arrives.
    - The judge should send the reply right after cancel. The responder runs the two as one sequence (cancel → wait until the screen settles → send).
14. **Message length:**
    - Multi-line messages of up to 8000 characters must pass through imessenger and tmux paste without breaking. Check messenger's limit and the paste path (msg-mgr).

## 14. Decisions (smon-mgr, 2026-10-09)
1. **§13-8 delay (owner v3 approved):**
   - If the **prompt window cache signature** matches, reuse the judge's earlier input (cache): option (b).
   - Everything else goes to a **small model**: option (a).
   - **Cache signature (`promptCacheSignature`, e973a52):**
     - The **whole window verbatim**, including every option text, their order and the CLI's reason phrase.
     - **Only the waiting command is masked**: matched token by token across wraps and box glyphs, including where an option echoes it.
     - A window whose options or wording differ **misses** (tested).
     - If the command cannot be found in the window, the window is hashed unmasked: no cross-command reuse.
   - Cache conditions:
     - **gate `pass` only**: `buildJudgeRequest` gives every other request a per-pending key that never hits;
     - same window signature;
     - the earlier input led to `outcome:approved`.
   - Invalidation: **one failure** (sbot `Judge.reportOutcome(req, false)` evicts), or a change to the signature rules.
   - Ledger `reply.via:"cache"` (sbot `JudgeResult.source === 'cache'`).
2. **§13-9: adopt the `smon pass reply` wrapper** (stale check + ledger linking). Bare imessenger send/cancel stays possible, but the wrapper is the recommended path.
3. **§13-11 (v3, corrected): `imessenger send --into-prompt [--no-enter]`** is a msg-mgr request (§6). The Responder is coded against it, with absence detection → escalate.

## 15. CLI adapter: CLI-specific paths come from the adapter (owner decision 2026-10-09, `decision-cli-adapter-paths-1009`; e07d1bd)
- **Shared smon code names no CLI's configuration paths.** `.claude` has been removed from `sessionPaths.ts` HOME_DIRS and from the comments.
- Interface (smon-approval `cliAdapter.ts`, injected as `TierDOptions.cliAdapter`, chosen by the session's `ctx.cli`):

  ```ts
  interface CliPermissionAdapter {
    readonly cli: string
    /** absolute paths or globs (`*`, `**`) of the CLI's OWN permission configuration */
    permissionConfigPaths(ctx: { home: string; cwd?: string; workspace?: string }): string[]
  }
  ```
- Effects:
  - **Write or edit by the session → DENY at rules-guard level.**
    - Covers bash segments, `sed -i`, interpreter write code, unparseable statements, Write/Edit targets and analyzer write targets.
    - Because rules-guard runs before the passbook, **no passbook entry can pass it**.
  - **Read → allowed** (normal judgment).
  - Credentials (`.ssh`, `.aws`, `.gnupg`, `.npmrc`, …) stay in shared code (sbot sensitive paths).
  - Reason label shows the **real path**: `cli-permission-config(<cli>): <absolute path>`.
  - A CLI without an adapter → nothing CLI-specific; writes get the ordinary judgment (e.g. outside the workspace → human).
- Example for Claude Code (adapter side, not smon):
  - `~/.claude/settings.json`, `~/.claude/settings.local.json`
  - `**/.claude/settings.json`, `**/.claude/settings.local.json`
  - `/etc/claude-code/managed-settings.json`
- **Where to implement (proposal; the adapters repo is outside smon):**
  - `integrated-session-tools/projects/adapters/packages/core/src/BaseAdapter.ts:13`: add an optional `getPermissionConfigPaths?(ctx): string[]` to `IAICliAdapter`.
  - `.../adapters/packages/claude/src/ClaudeAdapter.ts:24` (`class ClaudeAdapter`): implement it with the list above. Other CLIs (codex, gemini, cursor, …) implement theirs.
  - smon-cli `src/cli/patternProvider.ts` already keeps `cliTypeAdapters` (cliType → adapter). The gatekeeper/watch passes `{ cli, permissionConfigPaths: (ctx) => adapter.getPermissionConfigPaths?.(ctx) ?? [] }` as `TierDOptions.cliAdapter`.
  - Until then smon-cli may inject an interim shim with the Claude list. That shim belongs in smon-cli, never in smon-approval.
- **Next (before P5):** move the session-record lookup in `sessionContext.ts` (`~/.claude/sessions/<pid>.json`, `/tmp/claude-<uid>/…/scratchpad`) behind the same adapter (e.g. `resolveSessionRecord?(pid)` / `scratchpadDir?(record)`).
