# @ist/conpty-supervisor — architecture

OS-agnostic terminal-session engine that powers the Windows `ConPtyBackend`. The "Windows-side
mini tmux server" from `PLAN-windows-native-conpty.md` §2.

## Layering (owner directive: develop core on Linux, confirm edges on Windows)

```
        ┌─────────────────────────────────────────────┐
        │  OS-AGNOSTIC CORE (tested on WSL Linux node)  │
        │                                               │
        │  Supervisor ── registry Map<name, Session>    │
        │      │                                        │
        │      ├── ScreenBuffer (@xterm/headless)  ← capture fidelity (R1)
        │      ├── subscribers (stream / pipe-pane tee) │
        │      └── protocol + PipeServer/PipeClient (net)  ← named pipe (win) / unix sock (posix)
        └───────────────┬───────────────────────────────┘
                        │ injected seams (DI)
        ┌───────────────┴───────────────────────────────┐
        │  OS-SPECIFIC (confirmed on Windows node E2E)   │
        │   • IPtyModule   = node-pty (ConPTY prebuilt)  │
        │   • KillStrategy = taskkill /T /F (win) tree   │
        └────────────────────────────────────────────────┘
```

Only **two** pieces are genuinely OS-specific and both are **injected**:
1. `IPtyModule` — node-pty. On Linux it's forkpty (real ptys → the whole engine is integration-
   tested fast). On Windows it's ConPTY. A `FakePtyModule` can drive pure-unit tests.
   **Delivery (D14):** the GitLab registry drops `optionalDependencies`, so node-pty is not
   declared as a runtime dependency at all. The tarball vendors node-pty's win32 runtime under
   `vendor/node-pty/` (lib + win32-x64/arm64 prebuilds, no install scripts). `loadNodePty()` tries
   an installed `node-pty` first, then the vendor folder (win32). Nothing is built or downloaded
   at install or run time. On Linux/mac the real node-pty is a devDependency for tests only.
2. `KillStrategy` — `taskkill /T /F` on Windows (spike-proven process-tree kill), `SIGKILL` +
   process-group on POSIX.

Everything else — registry, capture buffer, the JSON-line control protocol, and the `net`-based
pipe transport (named pipe ↔ unix socket via the same API) — is platform-independent and covered
by the Linux integration suite.

## Why xterm/headless for capture

The spike (`REPORT-conpty-spike-m2-findings.md` §3.2) proved the in-house `@ist/ansi-parser`
cannot reconstruct a 2D cell grid (ignores absolute cursor addressing). `@xterm/headless`
reconstructs it → `renderPlain()` = `capture-pane -p`, `renderAnsi()` = `capture-pane -e` (own per-row SGR
serializer since 0.5; `@xterm/addon-serialize` used before).

## Kill ownership (R4/R8)

The daemon OWNS kill via `taskkill /T /F`. node-pty's internal console-list kill path
(`conpty_console_list_agent`) throws `AttachConsole failed` in headless contexts — non-fatal,
has a 5 s fallback, and is bypassed because we never rely on it. `useConptyDll:true` avoids the
fork entirely (capture parity confirmed in E2E) and is available as an option.

## Input fidelity (tmux parity)

- `send(asKeyName)` → `keys.ts keyNameToBytes`: the full tmux `send-keys` key-name system
  (case-insensitive names, `C-`/`M-`/`S-`/`^x` modifiers, F1–F12, keypad, xterm `CSI 1;<mod>`
  modified forms, DECCKM-aware arrows). Single characters pass as themselves; any other token
  throws `UnknownKeyNameError` (was: typed as literal text — `Down` became the word "Down").
- `sendText(text, {bracketed})` = tmux `paste-buffer -p`: wrapped in `ESC[200~…ESC[201~` in ONE
  pty write only while the app has DECSET 2004 on (tracked by `ScreenBuffer.bracketedPasteMode`
  from the output stream); otherwise a plain write. Wire: `sendText.bracketed?` (omitted → JSON
  unchanged). **Open win32 item:** whether conhost's ConPTY input parser forwards `ESC[200~` to
  the client app is unverified — Linux pty tests cover the engine/wire only.

## Capture / logs / subscriptions (tmux parity, 0.3.0-beta.1)

- `capture{joinWrapped}` = tmux `-J` (xterm `isWrapped` rows joined into the previous line; the
  pre-wrap segment untrimmed). `capture{ansi, lines}` now limits the ANSI serialization to the
  last N history rows (`-e -S -N`) — `lines` used to be ignored for ansi.
- `startLog(name, file, 'raw'|'rendered')` / `stopLog(name, format?)` (wire `logStart`/`logStop`):
  runtime output logs on a live session. `raw` = append pty bytes (tmux `pipe-pane 'cat >> f'`),
  `rendered` = the create-time `logFile` behaviour (plain transcript + `.raw` companion).
- Subscriptions are released: `PipeClient.subscribe` resolves with an unsubscribe fn →
  `unsubscribe{subId}`; pipe-server releases the data sink AND the exit callback (per connection,
  also on disconnect); the Router forwards the release to the host and releases a departed
  client's host subscriptions. Older clients (no `subId`) still get a no-op ack.

## Process → session lookup (H2 prep, 0.5.4) — `processTree.ts`

Question (smon/imessenger Windows port): *which supervisor session is process `pid` running in?*
tmux answers with `$TMUX`/pane pid; ConPTY has neither, and another process's environment
(`IST_SESSION_NAME`) cannot be read on Windows. The parent chain can:

```
host (node, hostPid) ─ pty root (SessionMeta.pid) ─ shell / cmd /c ─ … ─ pid
     └─ conhost/OpenConsole (also under the host)
```

- `findSessionForPid(pid, {pipePath?, sessions?, processTable?, timeoutMs?, maxDepth?})` →
  full session name (`ist--x`) or `null`. Never throws. Router `list` rows now carry `hostPid`.
- Steps: one `list` on the control pipe ∥ one process-table snapshot → `ancestorsOf(pid)` →
  `sessionForAncestry` (nearest ancestor equal to a session's pty pid or host pid wins).
- Snapshot: win32 = `powershell -EncodedCommand` + `Get-CimInstance Win32_Process`
  (ProcessId, ParentProcessId, CreationDate → unix ms); Linux/dev = `/proc/*/stat` (ppid, starttime).
  Node has no ppid API on Windows; CIM is the fallback the owner allowed. Cost ~0.3–1 s per
  snapshot (PowerShell start) — callers doing many lookups read `readProcessTable()` once and pass
  `processTable`.
- PID reuse: Windows keeps a dead parent's number in ParentProcessId. An "ancestor" whose creation
  time is later than its child's is a reused number → the chain stops (→ usually `null`).
- Known `null` cases (fail-closed): an intermediate process exited (orphaned chain — e.g. a
  detached grandchild whose launcher ended), daemon unreachable, PowerShell/CIM unavailable or
  over `timeoutMs` (default 5 s), process not under any session.
- Not done here: mapping to the consumer's logical name (strip the backend namespace, e.g.
  `ist--`), and ConPtyCore `identity.processTree` (still false) — a consumer/back-end follow-up.

## Files
- `Supervisor.ts` — engine (create/send/capture/has/list/kill/stream/setenv)
- `keys.ts` — tmux key-name → VT input bytes
- `ScreenBuffer.ts` — xterm grid wrapper (+ app input modes: bracketed paste, DECCKM)
- `kill.ts` — injectable KillStrategy (win/posix)
- `pty-types.ts` — IPtyModule DI seam
- `protocol.ts` — JSON-line control protocol + line decoder
- `pipe-server.ts` / `pipe-client.ts` — net transport (named pipe / unix socket)
- `daemon.ts` — standalone daemon entry (PLAN §2.7)
- `processTree.ts` — process → session lookup (`findSessionForPid`, H2 prep)

## TODO / backlog (post-MVP)
- Daemon lifecycle hardening: detached/service-ized, idle self-exit, auto-restart (R4).
- sendText bracketed paste: engine + wire done; Windows conhost pass-through still to verify.
- scrollback capacity policy (R1 remainder).
- Job Object kill as an alternative to taskkill.
