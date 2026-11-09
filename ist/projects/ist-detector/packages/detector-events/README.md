# @ist/detector-events

Detector event log — **types + writer + reader** for the structured JSONL log the
detector agent writes to `~/.ist/logs/detector-events/YYYY-MM-DD.jsonl`.

Pure leaf: no runtime dependencies (node built-ins only). The producer is
`@ist/detector-agent`; consumers (e.g. ist-stats) use the reader to replay
per-session state history.

## Consumer usage (reader)

```ts
import { readEvents, type DetectorEventRecord } from '@ist/detector-events'

// All events of 2026-10-20 … 2026-10-24 (UTC days, inclusive), oldest first.
for await (const e of readEvents({ from: '2026-10-20', to: '2026-10-24' })) {
  if (e.v !== 1) continue                 // your choice: handle or skip newer schema
  switch (e.event) {
    case 'status':        /* e.session, e.from?, e.to */ break
    case 'session_ended': /* e.reason: 'tmux_gone' | 'unmonitored' | future value */ break
    case 'heartbeat':     /* e.n = watched-session count */ break
    default:              /* unknown (newer) event — passed through, ignore or log */
  }
}

// Diagnostics for skipped lines
let broken = 0
for await (const _ of readEvents({ onSkip: () => broken++ })) { /* … */ }
```

| API | Notes |
|-----|-------|
| `readEvents({ dir?, from?, to?, onSkip? })` | `AsyncGenerator<DetectorEventRecord>`. Files in UTC-day order, lines in file order (streamed with `readline`, no full-file load). `from`/`to`: `'YYYY-MM-DD'` or `Date` (its UTC day), inclusive; omitted = open-ended. `dir` default = `resolveEventLogDir()` (env below). |
| `DetectorEventRecord` | The line object **as written**: `v` (number) and `event` (string) are guaranteed; all known fields typed; **unknown fields, event and reason values are passed through** untouched. |
| broken lines | Partial line (crash), NUL garbage, non-object JSON, missing `v`/`event` → **skipped, never thrown**; reported to `onSkip({ file, line, reason: 'parse' \| 'invalid' \| 'io' })`. Missing dir / file deleted mid-read → nothing for it. |
| errors | Only an invalid `from`/`to` argument throws (`RangeError`, at the first `next()`). |
| `listEventLogDays(dir?)` | Sorted UTC days that have a file. |
| `parseEventLine(line)` | Single-line parse: record or skip reason. |

The reader does not dedupe or reorder: `seq` is strictly increasing **within a `run`**;
a `seq` gap means a dropped/failed write. Treat a change of `run` as a daemon restart.
The full schema (fields, events, `reason` values, run boundaries, versioning) is
documented in the `@ist/detector-agent` README, "Detector event log".

## Producer usage (writer)

```ts
import { EventLog } from '@ist/detector-events'

const log = new EventLog()                       // dir / retention / caps from env
log.emit('daemon_start', '', { pid: process.pid })
log.emit('status', 'alpha', { from: 'idle', to: 'active' })
setInterval(() => log.maybePrune(), 60 * 60_000).unref() // retention + total cap (acts once per UTC day)
```

Safety contract of the writer:

1. **Best-effort** — `emit()` / `maybePrune()` never throw. A write failure is warned
   once per instance and the event is dropped (`emit` returns `null`).
2. **Non-blocking for the main work** — one small synchronous `appendFileSync` per event
   (event rate is low); no fsync, no reads of existing records on the hot path. Tail
   repair / prune touch the disk only on file open / once per UTC day.
3. **Format stable** — `v: 1` lines, key order `v, ts, run, seq, event, session, …`;
   evolution is additive only (see Versioning).
4. **Bounded disk use** — one file per UTC day, retention, per-day cap, total cap (below).
5. **Metadata only** — names, raw states, cli type, profile, pids, counts. Never screen
   content or message bodies.

Also exported: `repairEventLogTail`, `pruneEventLogs`, `resolveEventLogDir`,
`resolveRetentionDays`, `resolveMaxDayBytes`, `resolveMaxTotalBytes`,
`resolveHeartbeatSec`, `utcDay`, `newRunId`, `EVENT_LOG_VERSION`, `DEFAULT_*` constants.

## Disk limits & environment

| Variable | Meaning | Default |
|----------|---------|---------|
| `IST_LOG_DIR` | Base log directory | `~/.ist/logs` |
| `IST_DETECTOR_EVENTS_DIR` | Event log directory | `$IST_LOG_DIR/detector-events` |
| `IST_DETECTOR_EVENTS_RETENTION_DAYS` | Daily files older than N days are deleted | `100` |
| `IST_DETECTOR_EVENTS_MAX_DAY_MB` | Per-day file cap. When an append would exceed it, events are **dropped** (seq gap, one warning) until the next UTC day. `0` = unlimited. | `50` |
| `IST_DETECTOR_EVENTS_MAX_TOTAL_MB` | Directory cap. At prune time (start + once per UTC day, after retention) the oldest daily files are deleted until the total fits; today's file is never deleted. `0` = unlimited. | `1024` |
| `IST_DETECTOR_HEARTBEAT_SEC` | `heartbeat` interval used by the agent (`0`/negative = disabled) | `60` |

Between prunes the directory can exceed the total cap by at most one day's file
(itself bounded by the per-day cap). Only `YYYY-MM-DD.jsonl` files are ever deleted.

**Validation:** an invalid `retentionDays` option (non-finite or `<= 0`) falls back to
100 days; a non-finite `maxDayBytes` / `maxTotalBytes` option falls back to its default
(negative = `0` = unlimited). Invalid options produce one warning at construction. A throwing `warn` sink is swallowed. Env
values are parsed by the `resolve*` helpers and fall back to defaults silently (same as
the pre-existing `IST_DETECTOR_EVENTS_RETENTION_DAYS` behaviour). Retention and the
total cap never delete **today's** file.

**Warnings:** write-failure and day-cap warnings are emitted at most once per kind per
UTC day per `EventLog`. Before dropping an event at the day cap, the real file size is
re-checked (so an externally deleted/truncated file resumes logging the same day).

## Known limitations / TODO

Accepted for 0.1.0 (from pre-publish QA); candidates for later releases:

- **M2** — `maybePrune()` does not log which files the retention / total cap deleted
  (`pruneEventLogs` returns the list; the writer discards it). No check that
  `maxTotalBytes >= maxDayBytes`.
- **M3 (partial)** — the day-cap size is tracked per instance and re-checked only at the
  cap boundary, so two concurrent writers on one file could overshoot the cap (up to ~2×).
  The agent runs as a singleton (lock), so this does not occur in practice.
- **L1** — the reader checks only `v` (number) and `event` (string) at runtime; `ts`,
  `seq`, `session` are typed but not validated.
- **L2** — the reader's `io` skip path (EISDIR/EACCES) has no test; `engines >=18` is
  not CI-verified (tested on Node 22).
- **L3** — `readline` buffers a very long line without newlines (e.g. huge NUL run) in full.
- **L4** — tail repair ignores `readSync`'s bytesRead and can race with a second writer.
- **L5** — `now()` is called more than once per `emit` (tiny skew possible at midnight).
- **L6** — warnings keep the historical `[Multi-Agent]` prefix (unchanged on move).
- **L7** — source maps reference `src/`, which is not shipped.
- **N2** — no `lint` script (no linter configured; `typecheck` + tests run in `prepublishOnly`).
- **N4** — with `HOME` unset the default dir becomes the relative `undefined/.ist/logs/…`
  (pre-existing env behaviour, kept unchanged on move; could use `os.homedir()`).
- **N5** — cap options: negative = unlimited (`0`), but `-Infinity` (non-finite) = default.
- Structure — the reader imports path/day helpers from `writer.ts`; could move to `paths.ts`.

## Versioning

Adding fields or new `event`/`reason` values keeps `v`; consumers must ignore unknown
fields (the reader passes them through). Changing the meaning or type of an existing
field/event increments `v`.

## License

See [LICENSE](./LICENSE).
