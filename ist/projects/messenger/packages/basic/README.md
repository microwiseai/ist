# @ist/basic-messenger

Minimal tmux-based messaging for AI CLI sessions.

## Install

```bash
gitlab-install add @ist/basic-messenger
```

## Usage

### Send message

```typescript
import { send, cancel } from '@ist/basic-messenger'

// Fire-and-forget send
await send('worker-session', 'Do the task')

// Cancel and send new message
await cancel('worker-session', { followUpMessage: 'Do this instead' })
```

### BasicSender class

```typescript
import { BasicSender } from '@ist/basic-messenger'

const sender = new BasicSender()

// Send with options
await sender.send('target', 'message', {
  submit: true,        // Press Enter after paste (default: true)
  postPasteDelay: 200  // Delay before Enter in ms (default: 200)
})

// Cancel (send Escape)
await sender.cancel('target', {
  followUpMessage: 'New task',
  postEscapeDelay: 300
})
```

### Low-level tmux operations

```typescript
import { tmux } from '@ist/basic-messenger'

await tmux.sendKeys('session-name', 'text')     // Send text + Enter
await tmux.sendText('session-name', 'text')     // Send text only (no Enter)
await tmux.sendEnter('session-name')            // Send Enter key
await tmux.sendEscape('session-name')           // Send Escape key
await tmux.sendKey('session-name', 'Down')      // Press one named key (no Enter)
await tmux.sendLiteral('session-name', 'text')  // Type text literally (send-keys -l, no Enter)
await tmux.capturePane('session-name')          // Capture pane content
await tmux.hasSession('session-name')           // Check session exists
await tmux.listSessions()                       // List all tmux sessions
await tmux.getCurrentSession()                  // Current session name or null (async since 0.5.0)
```

Since 0.5.0 every call goes through [`@ist/terminal-backend`](https://gitlab.com/microwiseai) (Linux: tmux as an argv, no shell; Windows: ConPTY).
The tmux arguments are byte-identical to 0.4.x.

On Windows (ConPTY):
- **Names**: you use the user name (`m1`); the supervisor session is `ist--m1`. The backend adds `ist--`
  (a name that already has it is left alone), and `listSessions` / `getCurrentSession` return `m1`.
  `tmux.toUserSessionName(name, backendType)` does the reverse mapping. Linux tmux names are unchanged.
- **Reads never start the supervisor**: `hasSession`, `listSessions`, `capturePane` connect with
  auto-start off. If no supervisor is running there is no session: `false`, `[]`, or
  `TerminalSessionNotFoundError`. Input calls (`sendKeys`, …) still start it when needed.
  The pipe is the one operating supervisor pipe (`IST_SUPERVISOR_PIPE` only for tests).
- **Multi-line text is always a bracketed paste**, `sendLiteral` included.

Session names must match `[A-Za-z0-9._-]+` and `tmux.sendKey` accepts only tmux key names
(`Enter`, `Escape`, `Up`, `C-c`, `M-x`, `F1`–`F12`, one letter/digit …). Anything else throws
`tmux.UnsafeTmuxArgError` before a shell is started (these values go into `tmux` shell commands).

## Timing

The `sendKeys` function uses a two-stage delay for reliability:

```
load-buffer -> 50ms -> paste-buffer -> 200ms -> Enter
```

- **50ms after load-buffer**: Ensures buffer is ready before paste
- **200ms after paste**: Ensures paste completes before Enter

This prevents race conditions in slow terminals where Enter could fire before paste completes.

## Event log

Every automated path that injects text or keys into a session writes **exactly one JSON line** to
`~/.ist/logs/messenger-events/YYYY-MM-DD.jsonl` (UTC).

Since 0.4.0 the event log is its own package, **[`@ist/messenger-events`](https://gitlab.com/microwiseai/ist.projects.messenger.packages.events)**.
basic-messenger depends on it and re-exports it, so `import { eventLog } from '@ist/basic-messenger'`
and the `Event*` types work as before. The tmux input primitives (`sendKeys`, `sendText`, `sendKey`,
`sendEnter`, `sendEscape`) and `BasicSender.send` / `send()` write through it. The log's `ver`
field is still the basic-messenger version. `evVer` is the messenger-events version.

```typescript
import { eventLog, tmux } from '@ist/basic-messenger'

await eventLog.scope({ event: 'approve', via: 'cli', to: 'worker' }, async (rec) => {
  await tmux.sendKey('worker', 'y')   // accumulated into this one line
})
```

See the **messenger-events README** for:
- the line format (fields, `ok`, event values, deduplication, session-name normalization)
- the reader (`readEvents`)
- retention and caps: `IST_MESSENGER_EVENTLOG_RETENTION_DAYS` (120), `IST_MESSENGER_EVENTLOG_DAILY_MAX_MB` (64), `IST_MESSENGER_EVENTLOG_TOTAL_MAX_MB` (1024)
- the other environment variables (`IST_MESSENGER_EVENTLOG=0`, `IST_MESSENGER_EVENTLOG_DIR`, `IST_MESSENGER_FROM`, `IST_MESSENGER_CALLER`)

`IST_MESSENGER_EVENTLOG_BODY` was **removed in 0.4.0**. The text body is never stored, only
`len`, `sha12`, `tag` and session names.

## API

### Types

```typescript
interface SendOptions {
  submit?: boolean        // Press Enter after paste (default: true)
  postPasteDelay?: number // Delay before Enter in ms (default: 200)
}

interface SendResult {
  success: boolean
  error?: string
}

interface CancelOptions {
  followUpMessage?: string
  postEscapeDelay?: number  // Delay after Escape in ms (default: 300)
  submit?: boolean
  postPasteDelay?: number
}

interface CancelResult {
  success: boolean
  error?: string
}
```

## License

SSPL-1.0
