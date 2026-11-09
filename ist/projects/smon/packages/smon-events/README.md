# @ist/smon-events

smon's structured data contract for consumers (switchboard collector, ist-stats,
`smon status`, …): **types + readers**, so nobody parses smon files by hand.
Also the writer for the new event stream.

Pure leaf: **no `@ist/smon-*` dependencies**. ESM, Node >= 18.

| Data | Path | This package |
|------|------|--------------|
| Event stream | `~/.ist/smon/events/<YYYY-MM-DD>.jsonl` | types, `createEventWriter`, `readEvents`, `pruneEvents` |
| Live snapshot | `~/.ist/smon/live/<pid>.json` | types (owned here, written by smon-core), `readLiveStates` |
| Daemon instance | `~/.ist/smon/<pid>.json` | types (written by smon-cli), `readInstances` |
| Escalation details | `~/.ist/smon/escalations/<session>-<YYYYMMDD>-<HHMMSS>-<ms>.txt` | `listEscalations` (metadata only) |

The daemon text logs (`~/.ist/smon/logs/*.log`) are for humans and are **not** part of the contract.

## 1. Event stream (v1)

- Dir: `$SMON_EVENTS_DIR` or `~/.ist/smon/events` (dir 0700, files 0600).
- File: one per UTC day of the event's `ts`: `<YYYY-MM-DD>.jsonl`, one JSON object per line.
- Envelope: `{ v: 1, id, ts: "<ISO UTC ms>", type, pid, ...payload }` (`id` = writer-owned unique id, see Writer; `pid` = writing process).

| type | payload |
|------|---------|
| `watch.start` | `daemon: number` (pid), `sessions: string[]`, `patterns: string[]`, `notify: string \| null`, `selfWatch: {session, status} \| null`, `escalateTo: string \| null`, `strategy?: string`, `version?: string` |
| `watch.stop` | `daemon: number`, `reason?: string` |
| `waiting.transition` | `session`, `role: 'primary' \| 'approve' \| 'self-watch'`, `from: WaitingStatus \| null`, `to: WaitingStatus \| null` — `WaitingStatus` = `'pending' \| 'escalated' \| 'judging'` (open set), `null` = not waiting |
| `prompt.closed` | `session`, `resolvedBy: 'smon' \| 'external'`, `option?: string`, `durationMs: number` |
| `escalation.delivery` | `session`, `role`, `at: number` (epoch ms, identifies the escalation), `from`, `to`: `'queued' \| 'delivered' \| 'failed' \| null` — `from: null` = escalation appeared, `to: null` = gone (waiting run ended / replaced). Derived by polling the live snapshot: a state shorter than one poll interval may be missed |
| `writer.dropped` | `reason: 'queue-overflow' \| 'daily-cap'`, `count: number` (written by the writer itself) |

```ts
import { createEventWriter, readEvents, isEventType } from '@ist/smon-events'

const w = createEventWriter()            // never throws, never blocks
w.emit({ type: 'waiting.transition', session: 'w-1', role: 'primary', from: null, to: 'pending' })
await w.close()                          // shutdown / tests (best effort)

for await (const e of readEvents({ from: '2026-10-25', to: '2026-10-25', types: ['prompt.closed'] })) {  // whole UTC day
  if (isEventType(e, 'prompt.closed')) console.log(e.session, e.durationMs)
}
```

### Writer (`createEventWriter(opts)`)

- `emit(event)`: validates, serializes and enqueues only — no I/O, no await, no lock. `v`/`ts`/`pid` are filled when absent; `ts` is normalized to ISO UTC ms. Never throws.
- **Allowlist (privacy boundary):** only `watch.start`, `watch.stop`, `waiting.transition`, `prompt.closed`, `escalation.delivery` are accepted, and only their schema fields above are copied (`selfWatch` → just `{session, status}`); any other field is silently dropped. Unknown/missing type, a missing or mistyped required field, an invalid `ts` or `pid` → rejected, counted in `stats().droppedInvalid`. `writer.dropped` is reserved for the writer.
- Drain: on `setImmediate`, `fs.promises.appendFile` per day file (whole lines).
- Queue: `maxQueue` (default 10000); overflow drops the **oldest**, counted, and reported as one `writer.dropped {reason:'queue-overflow'}` line (the count is kept until that line is actually written).
- Daily cap: `dailyMaxBytes` (default 50MB, `$SMON_EVENTS_DAILY_MAX_MB`). Once a line would exceed it, everything further for that day is dropped and one `writer.dropped {reason:'daily-cap'}` line is appended (may exceed the cap by that line).
- Invalid options (`NaN`, `±Infinity`, `<= 0`, fractional `maxQueue`/`dailyMaxBytes`) → defaults; `$SMON_EVENTS_DAILY_MAX_MB` = 0 / invalid → 50.
- **Caps are per process:** the queue bound and daily cap are tracked in memory by each writer; several processes appending to the same day file are not coordinated, so the combined file may exceed the cap.
- I/O failure (e.g. unwritable dir): events are dropped and counted in `droppedError`; nothing surfaces.
- `stats()`: `{written, droppedQueue, droppedDailyCap, droppedError, droppedInvalid, droppedClosed, queued}`.

**Host shutdown contract** (the package installs no process hooks):

```ts
// graceful shutdown: bounded wait
await Promise.race([writer.close(), new Promise((r) => setTimeout(r, 2000))])
// last resort, in the host:
process.on('exit', () => writer.closeSync())   // appends what is still queued, synchronously
```

`close()` never rejects. `closeSync()` never throws and writes synchronously, in order: the batch the async drain has **in flight**, then the queue. If that in-flight batch's `appendFile` was not issued yet, `closeSync` takes it over and the drain skips it when it resumes. If it was already issued, `closeSync` writes it again as already admitted: it is not checked against the cap a second time. A duplicate is preferred over loss. Events emitted after `close`/`closeSync` are dropped (`droppedClosed`).

**Event id & duplicates on disk.** Every line carries a writer-owned `id` = `<16 hex (8 random bytes per writer)>-<seq base36>`; a caller-supplied `id` is never written. Because of the re-write above, a day file can contain the same event (same `id`) twice. Raw tools (`grep`, `jq`, `wc -l`) see both copies; `readEvents()` dedupes by `id` (default). `stats().written` counts physical lines, including such duplicates.

### Prune (`pruneEvents({dir, days, totalMaxBytes, now})`)

Deletes whole day files, oldest first: files older than `days` UTC days (today counts as day 1), then oldest until the total is within `totalMaxBytes` (default 500MB, `$SMON_EVENTS_TOTAL_MAX_MB`; 0/invalid → 500). Never deletes today's file. Never throws; an invalid `now` uses `Date.now()`. Returns `{deleted, remainingBytes}`. Call at daemon start / periodically — the writer never deletes.

`days` default = `resolveRetentionDays()`, parsed exactly like smon-cli `logRetention.resolveRetentionDays` from `$SMON_LOG_RETENTION_DAYS`: integer `>= 1` → days; `0` / negative → **0 = age-based deletion OFF** (the total cap still runs); anything else → 30.

### Reader (`readEvents({from?, to?, dir?, types?, dedupe?})`)

`AsyncIterable<SmonEvent>` over `from <= ts <= to`, day files ascending, append order within a day (not necessarily `ts` order — sort if it matters). `dedupe` (default `true`, same as `readAudit`): a repeated `id` within one day file is yielded once (the set resets per file); lines without an `id` are never deduped; `dedupe: false` yields every physical line.

Range rule (identical to `@ist/smon-audit` `readAudit`; also used by `listEscalations`): `from`/`to` are `Date | ISO string | 'YYYY-MM-DD'`, **both inclusive**; a bare day means the whole UTC day (`from` = 00:00:00.000Z, `to` = 23:59:59.999Z); omitted = unbounded. An invalid bound (Invalid Date, unparseable string, impossible day such as `2026-02-30`, non-Date/string) yields **nothing** and never throws. A bound string without a timezone (e.g. `2026-10-25T09:00:00`) is parsed as **host-local** time by `Date.parse`; pass `Date`, a `Z`/offset ISO string, or a bare day. Writers must stamp `ts` with `toISOString()` (`emit` normalizes it).

Broken lines (bad JSON, non-object, missing `type`/`ts`) are skipped. Unknown fields and unknown types are passed through untouched (`UnknownEvent`); `v` is exposed as written (absent ⇒ treat as v0). Missing dir ⇒ nothing.

## 2. Live snapshot (`~/.ist/smon/live/<pid>.json`, schemaVersion 1)

Types/constants moved verbatim from `@ist/smon-core` `liveState.ts` (format unchanged): `LiveStateFile`, `LiveSessionState`, `LiveWaitingStatus`, `LiveEscalation`, `LiveRole`, `LiveSessionStateName`, `LIVE_STATE_SCHEMA_VERSION`, `LIVE_HEARTBEAT_MS`, `LIVE_STALE_AFTER_MS`, `defaultLiveStateDir()` (`$SMON_LIVE_DIR`). The writer stays in smon-core, which will re-export these types (Phase B).

`readLiveStates({dir?, now?, isAlive?, redact?})` → `{pid, path, state, alive, fresh}[]` sorted by pid; `fresh = alive && now - lastUpdated <= LIVE_STALE_AFTER_MS`. Skipped: tmp/broken files and files whose `pid` is not a positive integer equal to the file-name pid.

> ⚠️ **Full text by default.** `judgmentTarget` and `escalation.reason` hold the full command / prompt text (existing format, used for human approval), and the default result is the file **verbatim**.
> **For anything shared or stored (collectors, dashboards, stats, logs) use `readLiveStates({ redact: true })`** (safety condition 5): both fields are removed and replaced by `judgmentTargetInfo` / `escalation.reasonInfo` = `{ length, sha256 }` (`sha256` = first 12 hex chars), or `null`. Other fields are kept. `redactLiveState(file)` and `fingerprintText(text)` are exported for the same purpose.

## 3. Daemon instance (`~/.ist/smon/<pid>.json`)

`SmonInstance` mirrors smon-cli's `SmonState` (`pid, sessions, patterns?, notifySession, startedAt, interval, kind?, notifyOnly?, strategy?, strategySource?, version?, features?, roles?, startedBy?, logFile?`) plus the new optional `escalateTo: string | null` (written by smon-cli > 0.10.4, Phase B; absent on older daemons). Removed by smon-cli on stop — use `watch.start`/`watch.stop` events for history.

`readInstances({dir?, isAlive?, includeDead?})` → `{pid, path, instance, alive}[]`; dead pids skipped unless `includeDead`; files whose `pid` is not a positive integer equal to the file-name pid are skipped. Read-only (never deletes stale files).

## 4. Escalation metadata

`listEscalations({from?, to?, dir?})` → `{session, ts, size, path}[]` sorted by ts (same inclusive range rule as `readEvents`), parsed from file names `<session>-<YYYYMMDD>-<HHMMSS>-<ms>.txt` (UTC; session may contain hyphens; it is the sanitized name, chars outside `[\w.-]` became `_`). Size comes from `stat`. **File bodies are never opened.** `parseEscalationFileName(name)` is exported.

## Compatibility rules

- Within a version (`v: 1`, `schemaVersion: 1`): **additive only** — new optional fields, new event types, new values of open sets (`WaitingStatus`, `role`, `resolvedBy`, `reason`).
- Readers MUST pass unknown fields/types/values through and must not fail on them.
- Any breaking change (rename, removal, type/meaning change) bumps `v` / `schemaVersion`; readers expose `v` so consumers can branch.
- Paths and file naming are part of the contract.

## Safety conditions

Original wording (switchboard request, accepted by smon):

1. 로그 쓰기는 best-effort — 실패해도 예외를 던지지 않고 본 기능에 영향 없음.
2. 승인/키 전송 경로를 막거나 늦추지 않음 — 동작 후(관찰 후) 기록, 동기 대기·잠금 없음.
3. 기존 포맷 변경 대신 필드/이벤트 추가 (기존 소비자 무영향, 버전 필드 유지).
4. 보존기간·용량 상한 둘 다 둠 (일 단위 파일 + N일 + 일/총 용량 cap).
5. 본문·화면·명령 전문은 기록하지 않음 (길이·해시·종류·세션명 수준만).

How this package meets them:

| # | Where |
|---|-------|
| 1 | `emit`/`flush`/`close`/`closeSync`/`pruneEvents`/readers never throw; I/O failures become dropped counters (`stats()`) or skipped entries. |
| 2 | `emit` is enqueue-only (no sync I/O, no await, no lock); the append runs later on `setImmediate`. Callers emit after acting. `closeSync` (sync I/O) is for `process.on('exit')` only. |
| 3 | v1 is additive-only (see Compatibility rules); `v` / `schemaVersion` kept on every record; live-snapshot format unchanged. |
| 4 | Day files + `pruneEvents` (retention `$SMON_LOG_RETENTION_DAYS`=30, 0 = off; total cap 500MB, oldest first) + per-day cap 50MB (rest of the day dropped, counted once). Caps are per process. |
| 5 | `emit` allowlist: only schema fields of known types are written (session names / kinds / counts / durations); `listEscalations` reads file names + sizes, never bodies. Live `judgmentTarget` / `escalation.reason` are full text: **use `readLiveStates({ redact: true })` for anything shared or stored.** |

## Env

| Var | Default | Meaning |
|-----|---------|---------|
| `SMON_EVENTS_DIR` | `~/.ist/smon/events` | event stream dir |
| `SMON_EVENTS_DAILY_MAX_MB` | 50 | per-day file cap (0/invalid → 50) |
| `SMON_EVENTS_TOTAL_MAX_MB` | 500 | events dir total cap, prune (0/invalid → 500) |
| `SMON_LOG_RETENTION_DAYS` | 30 | retention days, prune (0/negative = off; invalid → 30) |
| `SMON_LIVE_DIR` | `~/.ist/smon/live` | live snapshot dir |
