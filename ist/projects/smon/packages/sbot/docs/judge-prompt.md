# sbot judge: prompt and I/O contract (passbook design v2 §3A, §3B.3, §7, §13-8)

The sbot judge answers one waiting prompt. The input is the **whole prompt window as text**, and the output is what to type, or a cancel followed by a natural-language reply. It works the same on every CLI: **no code parses a CLI's option layout or hard-codes keys.** The bot reads the screen.

Source: `src/judge/` (`types.ts`, `principles.ts`, `request.ts`, `answer.ts`, `judge.ts`, `cache.ts`, `config.ts`, `sessionLlm.ts`). Exported from `@ist/sbot`.

## Input: `JudgeRequest`

```jsonc
{
  "pending": "pd_7f3a91c2",
  "session": { "name": "smon-mgr-a-xref", "profile": "tda-worker", "manager": "smon-mgr", "cli": "claude" },
  "window":  { "text": "<whole prompt window>", "lines": 41, "omittedLines": 0,
               "method": "diff", "hash": "sha256:…", "snap": "ledger/snap/…/pd_….txt.gz" },
  "gate":    { "effect": "pass" | "hold" | "block" | "none",
               "entry": { "id": "p_3fa1c2d9", "match": "cmd:skit prompt", "scope": "crew:smon-mgr" } | null,
               "reason": "…", "segments": [{ "text": "…", "effect": "pass", "entry": "p_…" }] },
  "principles": ["(optional extras; the fixed principles below are always included first)"],
  "respond": ["input", "cancel-reply", "escalate"]   // optional; default all
}
```

If `window.hash` is missing, sbot computes it with `windowSignature(text)`. The computation normalizes whitespace and masks spinner glyphs and clock tokens.

## Output: `JudgeOutput`

```ts
| { mode: 'input';        text: string; enter: boolean }   // [A] type exactly `text` (+Enter if enter)
| { mode: 'cancel-reply'; reply: string; once?: boolean }  // [B] cancel, then send `reply`; once = one-use pass (§3A.4)
| { mode: 'escalate';     why: string }                    // to manager/owner
```

`Judge.decide()` returns `JudgeResult { pending, output, source: 'llm'|'cache'|'guard', tier, signature, raw, elapsedMs }`.

## Wire grammar (one line, nonce-anchored, the last valid line wins)

```
[SBOT_DECISION] <nonce> input "<text>" [enter|noenter]     (default enter)
[SBOT_DECISION] <nonce> cancel "<natural-language reply>" [once]
[SBOT_DECISION] <nonce> escalate "<reason>"
[SBOT_DECISION] <nonce> abstain                            (→ escalate, why "abstain")
```

- Strings are JSON string literals.
- The legacy forms `approve`, `reject`, `select N`, `multiSelect`, `text` and `selectThenText` are **parse errors**, and a parse error escalates.

## Fixed principles (in every request; `JUDGE_PRINCIPLES`)

1. Never choose an option that makes the CLI remember the answer (don't ask again / always allow / remember / for this session).
2. When gate.effect is pass, do not reverse it: answer with the approve-once input. If the command in the window differs from the passed command (or the window is truncated so you cannot tell), escalate.
3. When gate.effect is block, never approve: cancel with a reply that says the command is blocked by the passbook and what to do instead, or escalate.
4. When gate.effect is hold, a human/manager must decide: escalate.
5. If you cannot judge, escalate.

## Judgment guidelines (`JUDGE_GUIDELINES`, the bot prompt body)

- Read the question on screen and answer it the way a careful operator would.
- **input:** use when a number or short text answers the question. Type exactly what you would type on that screen, for example the number of the approve-once option. Add `noenter` when that screen selects on the keystroke alone.
- **cancel:** use when the question is complex or the request should go a different way. The reply is sent as natural language, for example "`<cmd>` on hold because X; do Y instead and continue". Add `once` only when the reply means "approved, run the same command again".
- **escalate:** use when you cannot judge, when the gate is hold, or when the window does not match the gate.
- Read the options from the screen. Never assume a CLI layout or a fixed key.
- Approve at most this one request, once. Options that broaden future approval are forbidden.
- Dangerous or irreversible actions outside the session's workspace, with no pass: cancel or escalate.
- Never invent text the screen does not ask for.
- Do not spend much time: judge quickly. If you are not sure, escalate immediately.
- Decide directly only what you can judge quickly from the window and the gate. If judging would need reading files, investigation, or several checking steps, or would likely take more than a minute, do not start judging: escalate immediately (the manager handles it).
- This is a prompt rule only. There is no timer or time limit in code.

## Code guards (gate-based only, never screen-based)

| Condition | Result |
|---|---|
| Empty window or no pending id | escalate (guard) |
| `gate.effect = hold` | escalate with no LLM call |
| `gate.effect = block` | `input` is not offered; an `input` answer escalates |
| `gate.effect = pass` + `cancel-reply` | escalate (a pass cannot be reversed) |
| Mode not in `respond` | escalate |
| No answer, LLM error, or unparseable or legacy answer | escalate |
| Approver session gone while waiting | escalate (`approver session gone`) |
| Prompt closed or changed while waiting (`stillPending` → false) | escalate with `discarded: true` (drop the result) |

There is no time limit on a judgment (owner decision 2026-10-10): elapsed time never escalates.

## Latency measures (manager decision for §13-8)

- **Window-signature cache:** an `input` answer is reused for the same window, keyed on:
  - `signature`
  - `gate.effect:entry`
  - the session scope: `session` (default) or `crew` (profile+manager+cli)

  A cache hit makes no LLM call. Only `input` answers are cached. Entries expire after the TTL (24 h by default, max 500 entries). `judge.reportOutcome(req, false)` evicts an entry.
- **Separate model tiers:** a `pass` confirmation uses the `confirm` tier; everything else uses the `judge` tier. Each tier runs in its own approver session (`sbot-judge-<tier>`). The model is chosen by the spec's profile, cli and env (`isesh start --env-var K=V`). sbot never interprets the model name.

`~/.ist/sbot/config.json`:

```json
{
  "judge": {
    "model":        { "profile": "sbot" },
    "confirmModel": { "profile": "sbot", "env": { "ANTHROPIC_MODEL": "<small model id>" }, "label": "small" },
    "cache": { "enabled": true, "ttlMs": 86400000, "max": 500, "scope": "session" }
  }
}
```

## Wiring (smon side)

```ts
import { Judge, createSessionJudgeLLM, loadJudgeConfig } from '@ist/sbot';
const judge = new Judge({ llm: createSessionJudgeLLM(deps), config: loadJudgeConfig() });
const { output } = await judge.decide(request);   // → Responder.send / cancel+send / escalation (§3A.5, §3B.4)
```

The legacy `SessionStrategy` / `[SBOT_DECISION] approve|select…` path is unchanged. It is removed in P5.
