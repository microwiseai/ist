# @ist/messenger-events

The messenger input-injection event log (JSONL): the **writer** used by `@ist/basic-messenger`
(and through it `@ist/messenger-cli`), a **reader** for consumers such as ist-stats, and
retention / size caps.

This package has no runtime dependencies. Most callers keep using `eventLog` from
`@ist/basic-messenger`, which re-exports this package. Import this package directly when you only
need to **read** the log, or need the types.

## Install

```bash
glpkg install @ist/messenger-events@^0.1.0
```

## Reading the log

```typescript
import { readEvents, isSendEvent, isCappedEvent } from '@ist/messenger-events'

for await (const e of readEvents({ from: '2026-10-01', to: new Date(), onError: (err) => console.warn(err.file, err.line) })) {
  if (isCappedEvent(e)) continue          // the daily cap was hit: that day's later lines are missing
  if (isSendEvent(e)) console.log(e.ts, e.from, '→', e.to, e.len, e.tag ?? e.kind)
}
```

`readEvents({ from, to, dir?, onError? })` returns an `AsyncIterable<MessengerEvent>`.

- **Days:** it reads the UTC day files from the UTC day of `from` to the UTC day of `to`, both included, oldest first. Missing day files are skipped.
- **Bounds:** a `'YYYY-MM-DD'` string means the whole UTC day. A `Date`, or a full ISO timestamp string (any offset), also filters lines by `ts`, both ends included. Lines whose `ts` is not a parseable string are not filtered. An invalid bound throws `TypeError`. That is the only error `readEvents` throws.
- **Parsing:** each line is parsed with `JSON.parse`. Empty lines are ignored. A line that is not valid JSON, or is not a JSON object, is skipped and reported to `onError({ file, line, length, error })`. The raw text is not passed on. A torn last line from a write in progress is also reported this way. Without `onError`, broken lines are skipped silently. If `onError` throws, reading continues.
- **Pass-through:** each line is returned as it was parsed. Unknown fields are kept, and `v` is exposed as written, so check `e.v` before you rely on a field.
- `dir` defaults to `logDir()`, i.e. `IST_MESSENGER_EVENTLOG_DIR` or `~/.ist/logs/messenger-events`.

Type guards: `isSendEvent`, `isKeyEvent`, `isCappedEvent`, `isOperationEvent` (any line except `capped`).
Helper: `daysBetween(a, b)` lists the UTC days from `a` to `b`, both included.

## Writing (API)

```typescript
import { eventLog } from '@ist/messenger-events'   // or from '@ist/basic-messenger'

eventLog.configure({ caller: 'smon' })            // process-wide defaults for lib lines

await eventLog.scope(
  { event: 'approve', via: 'cli', caller: 'imessenger', from: 'mgr', fromSrc: 'flag', to: 'worker' },
  async (rec) => {
    await tmux.sendKey('worker', 'y')               // basic-messenger primitive, accumulated: keys:['y']
    if (!confirmed) rec.fail('delivery_unconfirmed')
    rec.set({ attempt: 1 })
  }
)                                                   // → exactly one line, written after fn settles
```

`eventLog` also provides:

- `current()`: the active record, or `undefined`
- `filePath(date?)`, `logDir()`
- `reasonOf(err)`, `extractTag(text)`, `guessIstCaller(args)`
- `RETENTION_DAYS` / `DAILY_MAX_MB` / `TOTAL_MAX_MB` (defaults)
- `retentionDays()` / `dailyMaxBytes()` / `totalMaxBytes()` (effective values after env)

Input primitives are wrapped with the internal `_primitive(event, to, account, fn)`:
basic-messenger's `tmux.send*` functions use it.

**One copy per process.** The scope context and `configure()` state live on a process-global
(`Symbol.for('@ist/messenger-events.v1')`). If two copies of this package are installed (for
example one nested under basic-messenger and one under messenger-cli), nested scopes still fold
into one line.

## Safety rules

1. Logging never throws into the caller. Every logging error is swallowed.
2. The line is written **after** the operation finishes. There are no locks and no synchronous waits on the key/approve path. The cap check is one cached `statSync` (at most every 2 s) plus a byte counter.
3. The format is only extended. Fields are added, never changed (`v` stays `1`).
4. Retention is N days, plus a daily cap and a total cap (below).
5. No text body or screen content is ever stored. Only `len`, `sha12`, `tag` and session names. `body` is a reserved key, so ctx extras and `rec.set()` cannot write it either.

## Event log format

Every automated path that injects text or keys into a session writes **exactly one JSON line**.
ist-stats reads this format verbatim; its rule is: *every automated path is recorded, so a wait that
resolves with no record was a human.*

- **Location:** `~/.ist/logs/messenger-events/YYYY-MM-DD.jsonl` (UTC date of `ts`). The directory is created automatically.
- **Write:** one `appendFileSync` per line. Every logging error is swallowed, so logging never changes what the call does.
- **Retention:** on the first write of each UTC day (marker file `.last-cleanup`), `YYYY-MM-DD.jsonl` files older than `IST_MESSENGER_EVENTLOG_RETENTION_DAYS` (default 120) days are deleted. Failures are ignored.
- **Total cap:** in the same daily cleanup, if all day files together are larger than `IST_MESSENGER_EVENTLOG_TOTAL_MAX_MB` (default 1024), the oldest days are deleted first until the total fits. Today's file is never deleted.
- **Daily cap:** a line that would push today's file past `IST_MESSENGER_EVENTLOG_DAILY_MAX_MB` (default 64) is not written. Instead, **one** `{event:'capped'}` line is written for that day, and every later line of that day is skipped. A marker file (`.capped-YYYY-MM-DD`, created exclusively) makes sure only one process writes the capped line. Old markers are removed by the daily cleanup.

### Fields (`v: 1`)

| Field | Type | Meaning |
|-------|------|---------|
| `v` | `1` | Schema version |
| `ts` | string | ISO-8601 UTC **start** time of the operation (when the scope or primitive began) |
| `event` | string | See event values below |
| `via` | `'cli' \| 'lib'` | `cli` = a messenger-cli command (one scope per command). `lib` = a library call (`BasicSender.send`/`send()`, or a tmux primitive called directly) |
| `caller` | string \| null | The calling program or component. If the `scope` ctx has a `callerSrc` **key** (even `null`), its `caller`/`callerSrc` are used as given (CLI `--caller` → `'flag'`). Otherwise it is resolved in this order: ctx `caller` (`option`) → `eventLog.configure({caller})` → `IST_MESSENGER_CALLER` → own `process.argv` guess → parent process guess → `null` |
| `callerSrc` | `'flag' \| 'option' \| 'config' \| 'env' \| 'self' \| 'parent' \| null` | Where `caller` came from. `flag` = CLI flag (set by the CLI). `self` = this process's `process.argv[1..]`. `parent` = `/proc/<ppid>/cmdline`. Both use the same match: the first arg (as given, or after realpath) that contains `node_modules/@ist/<pkg>/`. The innermost `@ist/<pkg>` is used, skipping `@ist/basic-messenger` and `@ist/messenger-events`. It is recorded as `'<pkg>@<version>'`, with the version from that package's `package.json` (`'<pkg>'` if it can't be read). Args under a test runner (`node_modules/.bin`, `vitest`, `jest`, `mocha`, …) are never matched. Cached once per process |
| `from` | string \| null | The sending session |
| `fromSrc` | `'flag' \| 'option' \| 'env' \| 'tmux' \| null` | How `from` was found: CLI `--from` flag / API option (`scope` ctx or `configure`) / `IST_MESSENGER_FROM` / current tmux session (`tmux display-message -p '#S'` when `$TMUX` is set, cached once per process) / not found |
| `fromTmux` | string? | The original `from` before prefix stripping. Present only when it differs (e.g. `ist--msg-mgr`) |
| `to` | string \| null | The target session, with any known prefix stripped (see [Session-name normalization](#session-name-normalization)) |
| `toTmux` | string? | The real tmux session name, when it differs from `to`: the original prefixed name, or the name `BasicSender.send` resolved to (`w1` → `ist--w1`) |
| `ok` | boolean | See [ok definition](#ok-definition) |
| `reason` | string? | Present only when `ok:false`, ≤200 chars. Either a **kebab-case code** (lib: `no-session`) or, for a thrown error, `error:<summary>` where summary = `[<err.code> ]<first line of message>` (e.g. `error:1 Command failed: tmux ...`) |
| `durMs` | number | End − start in ms (end = when the scope or primitive finished, just before the line is written) |
| `pid`, `ppid` | number | The writing process and its parent |
| `parentCmd` | string \| null | `/proc/<ppid>/comm` (`null` if it can't be read) |
| `ver` | string \| null | `@ist/basic-messenger` version. basic-messenger registers it as the host. `null` when this package is used without a host |
| `evVer` | string \| null | *Added in messenger-events 0.1.0.* `@ist/messenger-events` version |
| `len` | number? | Total injected text length in UTF-16 code units. Present only if text was injected |
| `sha12` | string? | First 12 hex chars of the sha256 of all injected text, concatenated in order |
| `keys` | string[]? | Named keys pressed, in order (e.g. `["Enter"]`, `["y"]`, `["Escape"]`). Present only if keys were sent |
| `kind` | string? | Explicit send classification, from `scope` ctx `kind`, `rec.set({kind})`, or `SendOptions.kind` |
| `tag` | string \| null? | Only on lines with text and no `kind`. It comes from a leading `[..]` in the **first** injected text: the first word inside the brackets, lowercased. If the word right after `]` is ALL CAPS (≥2 chars, trailing `:,.;!` ignored), `:` + that word (lowercased) is appended. Only `[a-z0-9:-]` is kept, max 40 chars. `'[smon] ESCALATE …'`→`smon:escalate`, `'[IDLE] x'`→`idle`, `'[from stats-mgr] …'`→`from`. `null` if there is no leading bracket |
| `stage` | `'typed' \| 'sent' \| 'verified'`? | *Placeholder, filled by the CLI.* How far delivery got. `typed` = pasted only (text left in the input box). `sent` = Enter sent, but submission not confirmed by watching the input box. `verified` = submission confirmed by watching the input box. `'submitted'` stays in the `EventStage` type for compatibility but is deprecated and not written |
| `attempts` | number? | *Placeholder (CLI).* Number of injection attempts |
| `holds` | number? | *Placeholder (CLI).* Number of holds/waits before delivery |
| `dialog` | boolean \| null? | *Placeholder (CLI).* Whether a dialog was detected on the target |
| `expect` | string? | *Placeholder (CLI).* Expected pane pattern after injection |
| `expectMatched` | boolean? | *Placeholder (CLI).* Whether `expect` matched |
| *(other)* | any | Event-specific extras from the `scope` ctx or `rec.set()` |

`body` is **never** written. Before 0.1.0 it was written only with `IST_MESSENGER_EVENTLOG_BODY=1`.
That switch has been removed, and the variable is now ignored.

The lib never sets the placeholder fields itself. They are typed (`EventResultFields`) so callers can
pass them in the `scope` ctx or through `rec.set()`.

### `capped` line

Written at most once per UTC day, as the last line of that day's file:

| Field | Type | Meaning |
|-------|------|---------|
| `v` | `1` | Schema version |
| `ts` | string | When the cap was hit |
| `event` | `'capped'` | |
| `day` | string | The capped UTC day (`YYYY-MM-DD`) |
| `capBytes` | number | The daily cap in bytes |
| `bytes` | number | The file size when the cap was hit |
| `pid` | number | The process that hit the cap |
| `evVer` | string \| null | `@ist/messenger-events` version |

After a `capped` line, that day's records are incomplete. Consumers that infer "no record means
human" must not apply that rule after the `capped` line's `ts` on that day.

### Session-name normalization

`from` and `to` are logged as **isesh session names**. The first known tmux prefix is stripped
(`ist--`, `logsession-`; exported as `DEFAULT_PREFIXES`, which basic-messenger's resolver shares),
so `ist--msg-mgr` becomes `msg-mgr`. This applies whatever the source (`tmux`, `env`, `option`,
`flag`). A value with no known prefix is left unchanged. A value that is only a prefix (e.g.
`ist--`) is also left unchanged. When stripping changes the name, the original is kept in
`fromTmux` / `toTmux`.

### ok definition

- **lib (`via:'lib'`):** `ok:true` means every tmux call finished without an exception. `ok:false` means
  the operation threw, a primitive inside it failed, or the code called `rec.fail()` (e.g.
  `BasicSender.send` → `no-session`). Delivery to the session is **not** verified.
- **CLI (`via:'cli'`):** defined by messenger-cli (see its README).

### Event values

| `event` | Written by |
|---------|-----------|
| `send` | `BasicSender.send` / `send()`, `tmux.sendKeys` (text + Enter → `len`, `sha12`, `keys:["Enter"]`), `tmux.sendText` |
| `key` | `tmux.sendKey`, `tmux.sendEnter`, `tmux.sendEscape` |
| `cancel`, `approve`, … | Set by the CLI in its `scope` ctx (via `cli`) |
| `capped` | This package, when the daily cap is hit (see above) |

Reads (`hasSession`, `capturePane`, `listSessions`, `getCurrentSession`) are not logged.

### Deduplication rule (one line per operation)

1. `eventLog.scope(ctx, fn)` writes one line when `fn` finishes.
2. Nested scopes write nothing. The inner callback gets the **outer** record, so the CLI's `cli` scope wraps `BasicSender.send`'s `lib` scope and only one line is written.
3. Inside a scope, input primitives write nothing. They only add to the scope's record (`keys[]`, `len`, `sha12`), and a primitive failure marks it `ok:false`.
4. Outside any scope, each input primitive call writes its own `via:'lib'` line.

## Environment variables

| Var | Default | Effect |
|-----|---------|--------|
| `IST_MESSENGER_EVENTLOG=0` | on | Disable logging entirely |
| `IST_MESSENGER_EVENTLOG_DIR` | `~/.ist/logs/messenger-events` | Override the log directory (tests) |
| `IST_MESSENGER_EVENTLOG_RETENTION_DAYS` | `120` | Delete day files older than N days (daily cleanup) |
| `IST_MESSENGER_EVENTLOG_DAILY_MAX_MB` | `64` | Daily file cap. When it is hit, one `capped` line is written and the rest of the day is skipped |
| `IST_MESSENGER_EVENTLOG_TOTAL_MAX_MB` | `1024` | Total cap. The daily cleanup deletes the oldest days first, never today |
| `IST_MESSENGER_FROM` | — | Default `from` (`fromSrc:'env'`) |
| `IST_MESSENGER_CALLER` | — | Default `caller` (`callerSrc:'env'`) |
| ~~`IST_MESSENGER_EVENTLOG_BODY`~~ | — | **Removed in 0.1.0.** Ignored, so the body is never stored |

The numeric variables must be positive numbers (MB values may have decimals). Empty, zero,
negative or non-numeric values fall back to the default, so the caps cannot be turned off.

> **Caution: inherited `$TMUX`.** A daemon started from a manager's tmux pane (e.g. smon) inherits
> `$TMUX`, so `from` detection reports the **manager's** session. When `fromSrc` is `tmux`, don't
> trust `from` alone. Tell callers apart with `caller` and `parentCmd`. Daemons should call
> `eventLog.configure({ caller: 'smon', from: null })` or set `IST_MESSENGER_FROM`.

## License

See [LICENSE](./LICENSE).
