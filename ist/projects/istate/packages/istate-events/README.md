# @ist/istate-events

Key-change history log for [`istate`](../istate): **types + writer + reader** for the
JSONL log at `~/.ist/logs/istate-events/YYYY-MM-DD.jsonl`.

- Pure leaf: **zero runtime dependencies** (node built-ins only).
- **CommonJS** build (`require()`-able from istate's CJS code); ESM consumers can
  `import { … } from '@ist/istate-events'` as well.
- History starts when a producer starts writing — there is no backfill.

## Contract

### Path

`<dir>/YYYY-MM-DD.jsonl`, one file per **UTC** day, one JSON object per line.

| `dir` resolution (first match) | |
|---|---|
| `new IstateEventLog({ dir })` / `readIstateEvents({ dir })` | explicit option |
| `$IST_ISTATE_EVENTS_DIR` | env override (tests) |
| `${IST_LOG_DIR}/istate-events` | shared IST log root |
| `~/.ist/logs/istate-events` | default |

### Event (v:1)

```jsonc
{
  "v": 1,                              // schema version; fields are only ever ADDED within v:1
  "ts": "2026-10-25T08:15:02.123Z",    // ISO UTC, ms
  "op": "set",                         // "set" | "unset" | "drop" | "rename"
  "scope": "session",                  // "session" | "namespace" | "global"
  "id": "worker-1",                    // session id / namespace name (omitted for global)
  "key": "manager",                    // set / unset only
  "fromLen": 9,  "fromHash": "…16 hex…",   // previous value (if there was one)
  "toLen": 9,    "toHash": "…16 hex…",     // new value (set only)
  "from": "state-mgr", "to": "other-mgr",  // plaintext — ONLY for allowlisted keys
  "newId": "worker-2"                  // rename only
  "cause": "ttl"                       // 0.1.1+, set/unset only: "clear" | "gc" | "ttl" (absent = direct set/delete)
}
```

- `*Len` = UTF-8 byte length of `JSON.stringify(value)`; `*Hash` = first 16 hex chars
  of sha256 of the same string. Equal hashes ⇒ equal values; values themselves are
  not recoverable.
- `from` / `to` plaintext is written **only** when `key` is in the allowlist (below)
  **and** the serialized value is ≤ 1024 bytes (`MAX_PLAIN_BYTES`); otherwise only
  len + hash.
- A missing `from*` means there was no previous value (new key); a missing `to*` means
  no new value (`unset`).
- `drop` / `rename` are whole-session operations: no `key`, no values. `rename` carries
  `newId`.

### Plain-value allowlist: `~/.ist/state/history.config.json`

The allowlist lives **only** in this config file; the code default is `[]` (nothing in
plaintext). Sample:

```json
{ "plainKeys": ["manager"] }
```

With this, `istate set manager …` history records the actual manager names
(`from` → `to`), so consumers can reconstruct membership lifetimes.

- Missing / unreadable / malformed file, wrong shapes → `{ plainKeys: [] }`. Reading
  never throws. Non-string / empty entries are ignored.
- The writer re-reads the file on every event (it is tiny), so changes apply
  immediately — no restart.
- Override the path with `$IST_ISTATE_HISTORY_CONFIG` (tests) or the `configPath`
  option; `plainKeys` option bypasses the file entirely.
- Read it yourself: `readHistoryConfig(path?)`, `resolveHistoryConfigPath()`.

## Producer usage (writer)

```js
const { recordIstateEvent } = require('@ist/istate-events')

// AFTER istate's own atomic write succeeded:
recordIstateEvent({ op: 'set',    scope: 'session', id: sid, key, from: prev, to: next })
recordIstateEvent({ op: 'unset',  scope: 'session', id: sid, key, from: prev })
recordIstateEvent({ op: 'drop',   scope: 'session', id: sid })
recordIstateEvent({ op: 'rename', scope: 'session', id: oldId, newId })
```

Pass **raw** values in `from` / `to` — the writer hashes them and decides about
plaintext. Omit `from` when the key did not exist before.

`recordIstateEvent` uses a process-wide default `IstateEventLog`. For custom settings:

```js
const { IstateEventLog } = require('@ist/istate-events')
const log = new IstateEventLog({ dir, configPath, plainKeys, retentionDays, maxDayBytes, maxTotalBytes, now, warn, disabled })
log.record(input)   // → written record, or null
```

| Env | Effect |
|---|---|
| `IST_ISTATE_EVENTS=off` (`0`, `false`) | writer disabled entirely |
| `IST_ISTATE_EVENTS_DEBUG=1` | default warn sink prints to stderr (otherwise warnings are silent) |
| `IST_ISTATE_EVENTS_DIR`, `IST_LOG_DIR` | directory (see Path) |
| `IST_ISTATE_HISTORY_CONFIG` | allowlist config path |

## Consumer usage (reader)

```js
const { readIstateEvents } = require('@ist/istate-events')

for await (const e of readIstateEvents({ from: '2026-10-20', to: '2026-10-25', key: 'manager' })) {
  if (e.v !== 1) continue            // newer schema: your choice
  // e.op, e.scope, e.id, e.key, e.from?, e.to?, e.newId? …
}
```

| Option | |
|---|---|
| `dir` | default as in Path |
| `from` / `to` | inclusive UTC days, `'YYYY-MM-DD'` or `Date`; omitted = open-ended |
| `id` | events whose `id` **or** `newId` equals it (follows a rename) |
| `key` | events for that key (excludes drop/rename, which have no key) |
| `onSkip({ file, line, reason })` | diagnostics: `'parse' \| 'invalid' \| 'io'` |

- Files in UTC-day order, lines in file order, streamed (`readline`).
- **Unknown fields, op and scope values pass through** untouched. Only `v` (number),
  `ts` (string), `op` (string) are required.
- Broken lines (torn tail after a crash, NUL garbage, non-object JSON, missing required
  fields) are **skipped, never thrown**. A missing dir / file deleted mid-read yields
  nothing for it. Only an invalid `from`/`to` throws (`RangeError`).
- Also: `listIstateEventDays(dir?)`, `parseIstateEventLine(line)`.

## Safety

1. **Best-effort.** `record()`, `recordIstateEvent()`, `maybePrune()` and the
   constructor never throw; any failure (I/O, invalid input, unserializable value,
   throwing warn sink) drops the event and returns `null`. The caller is never
   affected.
2. **No locks, no waiting, no async queue.** One small synchronous `appendFileSync`
   per event (plus a `stat` and a 1-byte tail read). Callers invoke it after their own
   write succeeded; a failed history write never undoes or blocks state changes.
3. **Versioned** (`v: 1`); the reader passes unknown fields through and skips broken
   lines.
4. **Bounded disk use** — retention **30 days**, **5 MB/day** (beyond it events are
   dropped for the rest of that UTC day), **50 MB total** (oldest daily files deleted,
   never today's). Pruning runs at most **once per UTC day** across all processes: a
   marker file `<dir>/.last-prune` holds the last prune day, so short-lived CLI
   processes pay one tiny read per write, not a directory scan. Only
   `YYYY-MM-DD.jsonl` files are ever deleted.
5. **No values except allowlisted keys.** Everything else is len + hash. The log never
   contains command lines or screen text.

Concurrent writers (several `istate` processes) append whole lines with `O_APPEND`;
a torn tail left by a crash is isolated on its own line by the next write and skipped
by the reader.

## Development

```bash
npm run build      # tsc → dist (CommonJS)
npm test           # build + node --test test/*.test.cjs
```

Publishing is owner-gated (see the istate architecture repo).
