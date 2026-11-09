# @ist/detector-agent

An agent package that captures local tmux sessions and sends them to the detection server.

## Installation

```bash
npm install @ist/detector-agent
```

## Basic Usage

### CLI mode

```bash
# Monitor a single session
detector-agent --session my-session --server ws://localhost:3100

# Daemon mode (automatically watch all ist-- sessions)
detector-agent daemon
detector-agent -d
```

### Programmatic usage

```typescript
import { DetectionAgent } from '@ist/detector-agent'

const agent = new DetectionAgent({
  sessionName: 'my-session',
  serverUrl: 'ws://localhost:3100',
  cliType: 'claude'
})

// Event handlers
agent.config.onStatus = (status) => {
  console.log(`Status: ${status.primary}/${status.detail}`)
}

await agent.start()

// Shutdown
agent.stop()
```

## API Reference

### `DetectionAgent`

```typescript
interface AgentConfig {
  sessionName: string               // Required: tmux session name
  serverUrl?: string                // Server URL (default: env or localhost:3100)
  cliType?: string                  // CLI type (default: 'claude')
  machineId?: string                // Machine ID (auto-generated)
  claudeSessionId?: string          // Claude session ID
  userId?: string                   // User ID
  pollIntervalMs?: number           // Polling interval (default: 200ms)
  tailLines?: number                // Number of captured lines (default: 100)
  useLegacyProtocol?: boolean       // Use the legacy protocol
  enableTokenTracking?: boolean     // Enable token tracking

  // Callbacks
  onConnect?: () => void
  onDisconnect?: () => void
  onRegistered?: () => void
  onStatus?: (status: SessionStatus) => void
  onError?: (error: Error) => void
}

const agent = new DetectionAgent(config)
```

#### Methods

| Method | Return | Description |
|--------|--------|-------------|
| `start()` | `Promise<void>` | Start the agent |
| `stop()` | `void` | Stop the agent |
| `getStatus()` | `SessionStatus \| null` | Current status |
| `isRegistered()` | `boolean` | Whether registered with the server |

### tmux utilities

```typescript
import { captureWithAnsi, isTmuxAvailable, sessionExists } from '@ist/detector-agent/tmux'

// Whether tmux is available
const available = await isTmuxAvailable()

// Whether the session exists
const exists = await sessionExists('my-session')

// Capture a session (stripped + ANSI)
const { stripped, ansi } = await captureWithAnsi('my-session', {
  tailLines: 100
})
```

## CLI Options

```
detector-agent [options]

Options:
  -s, --session <name>    Session name
  -u, --server <url>      Server URL
  -c, --cli <type>        CLI type (claude, cursor)
  -d, --daemon            Daemon mode (watch all sessions)
  --token-tracking        Enable token usage tracking
  -h, --help              Help
```

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `DETECTION_SERVER` | Detection server URL | `ws://localhost:3100` |
| `DETECTION_SERVER_DEV_URL` | Development server URL | - |
| `DETECTION_SERVER_PROD_URL` | Production server URL | - |
| `SESSION_NAME` | Session name | - |
| `CLI_TYPE` | CLI type | `claude` |
| `MACHINE_ID` | Machine ID | Auto-generated |
| `IST_SESSION_TOKEN` | IST login token override (else `~/.ist/credentials.json`) | - |
| `POLL_INTERVAL` | Polling interval (ms) | `200` |
| `ENABLE_TOKEN_TRACKING` | Token tracking | `false` |
| `IST_LOG_DIR` | Base log directory | `~/.ist/logs` |
| `IST_DETECTOR_EVENTS_DIR` | Structured event log directory | `$IST_LOG_DIR/detector-events` |
| `IST_DETECTOR_EVENTS_RETENTION_DAYS` | Days of daily event files kept | `100` |
| `IST_DETECTOR_EVENTS_MAX_DAY_MB` | Per-day event file cap; events beyond it are dropped until the next UTC day (`0` = unlimited) | `50` |
| `IST_DETECTOR_EVENTS_MAX_TOTAL_MB` | Total event-log directory cap; oldest daily files (never today's) deleted at prune time (`0` = unlimited) | `1024` |
| `IST_DETECTOR_HEARTBEAT_SEC` | `heartbeat` event interval in seconds (`0`/negative = disabled; invalid = default) | `60` |

## Detector event log (JSONL)

The daemon writes session lifecycle/state transitions as structured, append-only
JSONL so consumers (e.g. ist-stats) can **replay** state history with exact timestamps.

Types, writer and a tolerant reader live in **`@ist/detector-events`** — consumers should
read the log with its `readEvents({ from, to })` instead of parsing files by hand.

- **Written directly by the process** (`fs.appendFileSync`) — it does not depend on
  stdout redirection, so foreground runs, `detector-agent start` (detached daemon)
  and systemd all produce the same file. (`detector-agent.log`, by contrast, is the
  daemon child's redirected stdout/stderr.)
- **Path:** `~/.ist/logs/detector-events/YYYY-MM-DD.jsonl` — one file per **UTC** day
  (by the event's `ts`); the directory is created on demand. Records are only appended.
- **Tail repair:** when a daily file is opened (daemon start and each UTC day switch),
  a trailing run of NUL bytes (left by a crash / power loss) is truncated and, if the
  last remaining byte is not `\n`, a `\n` is appended so the next record starts on its
  own line. Bytes before the trailing NUL run are never modified (a partial line from
  a crash stays as-is — consumers must skip unparsable lines). Best-effort: a failure
  here does not stop logging.
- **Retention:** files whose date is older than `IST_DETECTOR_EVENTS_RETENTION_DAYS`
  (default **100**) days are deleted at daemon start and then once per UTC day.
  Only names matching `YYYY-MM-DD.jsonl` are touched; today's file is never deleted.
- **Size caps:** per-day file cap `IST_DETECTOR_EVENTS_MAX_DAY_MB` (default **50**) —
  further events that day are dropped (visible as a `seq` gap, one warning per day);
  total directory cap `IST_DETECTOR_EVENTS_MAX_TOTAL_MB` (default **1024**) — after
  retention, the oldest daily files are deleted until the total fits.
- **Failure:** a write failure is warned once and ignored — it never stops the daemon.

### Schema (`v: 1`)

```jsonc
{"v":1,"ts":"2026-10-05T08:15:02.123Z","run":"20261005T081502120Z-4242-9f3a1c","seq":1,"event":"daemon_start","session":"","pid":4242}
{"v":1,"ts":"2026-10-05T08:15:02.410Z","run":"20261005T081502120Z-4242-9f3a1c","seq":2,"event":"snapshot","session":"alpha","cliType":"claude","profile":"tda-worker","pid":5151}
{"v":1,"ts":"2026-10-05T08:15:03.002Z","run":"20261005T081502120Z-4242-9f3a1c","seq":3,"event":"status","session":"alpha","to":"idle"}
{"v":1,"ts":"2026-10-05T08:20:41.517Z","run":"20261005T081502120Z-4242-9f3a1c","seq":4,"event":"status","session":"alpha","from":"idle","to":"active"}
{"v":1,"ts":"2026-10-05T08:16:02.120Z","run":"20261005T081502120Z-4242-9f3a1c","seq":5,"event":"heartbeat","session":"","n":1}
{"v":1,"ts":"2026-10-05T09:01:12.004Z","run":"20261005T081502120Z-4242-9f3a1c","seq":9,"event":"session_ended","session":"alpha","from":"idle","reason":"tmux_gone"}
```

| Field | Type | Notes |
|-------|------|-------|
| `v` | int | Schema version (currently `1`). |
| `ts` | string | ISO-8601 UTC with milliseconds. |
| `run` | string | Unique per daemon process: `<UTC start, compact ms>-<pid>-<random hex>`. |
| `seq` | int | Strictly increasing within a `run` (starts at 1; continues across day files; shared by all events incl. `heartbeat`). A gap means a failed write. |
| `event` | string | See below. |
| `session` | string | Session display name (without `ist--`); `""` for daemon events. |
| `from` / `to` | string? | Raw detector states (`idle`, `active`, `waiting`, `stuck`, `dead`, `unknown`, …) — never folded. Omitted when not known. |
| `cliType` | string? | `snapshot` / `session_new`. |
| `profile` | string? | `snapshot` / `session_new`, when known. |
| `pid` | int? | `daemon_start`/`daemon_stop`: daemon pid. `snapshot`/`session_new`: tmux pane pid. |
| `reason` | string? | `session_ended` only (see below). |
| `n` | int? | `heartbeat` only: number of sessions currently watched (may be `0`). |

Events (emitted at the same points as the corresponding `[Multi-Agent]` text log lines,
whose format is unchanged):

| Event | When |
|-------|------|
| `daemon_start` | Daemon started (after auth gates). |
| `snapshot` | A session found by the **first scan** after `daemon_start` — the re-seed set. Every live tracked session appears once. `to` is omitted (the detector has not classified it yet); the first `status` follows. |
| `session_new` | A session discovered after the first scan. |
| `status` | State transition (`[Multi-Agent] <name>: status X -> Y`). The first one per session has no `from`. |
| `session_ended` | Session no longer tracked. `from` = last known state. |
| `heartbeat` | Periodic liveness tick every `IST_DETECTOR_HEARTBEAT_SEC` (default 60s; disabled if `<= 0`), from `daemon_start` until stop. `session:""`, `n` = watched-session count. No text-log counterpart. |
| `daemon_stop` | Graceful stop (SIGINT/SIGTERM, auth-fatal stop). **Best-effort** — absent after a crash/kill. |

`session_ended.reason` values (only ones the detector can actually distinguish):

| reason | Meaning |
|--------|---------|
| `tmux_gone` | The `ist--<name>` tmux session no longer exists (`tmux list-sessions`). |
| `unmonitored` | Detection was turned OFF server-side (monitored=off); the tmux session may still exist. |

**Run boundaries:** consumers must treat a change of `run` as a daemon restart
(all sessions of the previous run are implicitly ended at its last event) and must
**not** rely on `daemon_stop`. After `daemon_start`, the `snapshot` lines define the
live set. When `daemon_stop` is missing (crash/kill), the run's last `heartbeat`
(or any later event) bounds its end time to within one heartbeat interval.

**Versioning:** adding new fields or new `event`/`reason` values keeps `v`;
consumers must ignore unknown fields. Changing the meaning or type of an existing
field/event increments `v`.

## Dependencies

- `@ist/detection-types` - Type definitions / CLI type SSOT
- `@ist/detector-events` - Detector event log types + writer (+ reader for consumers)
- `@ist/terminal-backend` - tmux access (capture / list / has-session)
- `@ist/session-classifier` - Session role (`sessionRole`) resolution
- `@ist/connection-config` - Server URL SSOT (hosted by default)
- `@microwiseai/cli-auth` - IST login / credentials
- `@ist/token-stats-core` - Token stats push (bundled)

Server traffic is plain HTTP(S) via `fetch` — there is no `ws` dependency.

### Optional Dependencies

- `@ist/claude-token-reader` - Token usage tracking (when token tracking is enabled)

## License

MIT
