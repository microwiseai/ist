# Changelog

## 0.1.0 — 2026-10-25

Initial release. The event-log writer moved here from `@ist/basic-messenger` (src/eventLog.ts @ 0.3.1).
basic-messenger re-exports it, so its `eventLog` facade and types keep working.
The file path and format are unchanged (`~/.ist/logs/messenger-events/YYYY-MM-DD.jsonl`, `v:1`). Fields are only added.

### Added
- Writer (moved): `scope`, `_primitive`, `configure`, `current`, `filePath`, `logDir`, `reasonOf`, `extractTag`, `guessIstCaller`, caller/from resolution, session-name normalization (`DEFAULT_PREFIXES`, `stripKnownPrefix`), and the `eventLog` facade.
- Reader: `readEvents({from, to, dir?, onError?})` returns an `AsyncIterable` over the UTC day files.
  - Lines are parsed one by one. Broken lines are skipped and reported to `onError`, without the raw text.
  - Unknown fields and `v` pass through as written.
  - Type guards: `isSendEvent`, `isKeyEvent`, `isCappedEvent`, `isOperationEvent`. Helper: `daysBetween`.
- Line types: `MessengerEvent`, `MessengerEventCommon`, `MessengerSendEvent`, `MessengerKeyEvent`, `MessengerCappedEvent`.
- Retention is configurable with `IST_MESSENGER_EVENTLOG_RETENTION_DAYS` (default 120).
- Daily cap: `IST_MESSENGER_EVENTLOG_DAILY_MAX_MB` (default 64).
  - When the cap is hit, one `{event:'capped', day, capBytes, bytes, pid, evVer}` line is written for that day, and the rest of the day is skipped.
  - The exclusive marker `.capped-<day>` makes sure only one process writes that line.
  - The size check uses a cached `statSync` (at most every 2 s) plus a byte counter.
- Total cap: `IST_MESSENGER_EVENTLOG_TOTAL_MAX_MB` (default 1024). The daily cleanup deletes the oldest days first and never deletes today's file.
- New field `evVer` (`@ist/messenger-events` version). `ver` still means the `@ist/basic-messenger` version: basic-messenger registers it through `_registerHostVersion`. It is `null` when no host is registered.
- Scope and config state live on a process-global (`Symbol.for('@ist/messenger-events.v1')`), so duplicate installed copies still fold nested scopes into one line.
- `guessIstCaller` also skips `@ist/messenger-events`.

### Removed
- **`IST_MESSENGER_EVENTLOG_BODY`**. The text body is never stored, and the variable is ignored. Only `len`, `sha12`, `tag` and session names are recorded. `body` stays a reserved key, so ctx extras and `rec.set()` cannot write it either.
