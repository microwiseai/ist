# R4 Survivability — Implementation & Windows Handoff

Phase 5 applied the R4 PoC recommendation (C + B + D) to `@ist/conpty-supervisor` (+ a win32-gated
wiring change in `@ist/terminal-backend/ConPtyBackend`). **Additive & win32-only**: the in-process
`Supervisor` and the Linux/tmux paths are untouched. Linux verification is complete; **Windows
real-ConPTY validation is handed to detector** (scenarios below).

## Architecture (win32)

```
ConPtyBackend (mode:'daemon', win32)
  └─ connectDaemon(): connect control pipe; if absent → spawnDaemon()
        └─ spawns DETACHED  watchdog-daemon.js        (method B — keepalive)
               └─ Watchdog.spawn() → DETACHED  router-daemon.js   (control plane)
                     ├─ SessionRegistry → %LOCALAPPDATA%\ist\supervisor\sessions.json  (persist)
                     ├─ listen(): REATTACH = ping each persisted host pipe, keep live / prune stale
                     └─ create(name): spawn DETACHED host = existing daemon.js on
                           <control>-sess-<name>-<nonce> (0.5; was \\.\pipe\ist-sess-<name>) (Supervisor+PipeServer, ONE node-pty)
                        other ops (send/capture/has/list/kill/rename/resize/subscribe) → routed
                        to that host's pipe
```

Survival properties this delivers (vs. the old single-daemon model):
- **client disconnect → session lives** (already true; unchanged).
- **router death → sessions live**: hosts are independent detached processes; the router owns no ptys.
- **router restart → sessions reattached**: registry persisted; boot pings hosts, re-adopts survivors.
- **router crash → self-heal**: the watchdog respawns it, then it reattaches.

## What changed (files)
- `@ist/conpty-supervisor` (ADDITIVE): `SessionRegistry.ts`, `Router.ts`, `Watchdog.ts`,
  `router-daemon.ts`, `watchdog-daemon.ts`; `index.ts` exports; `package.json` export subpaths
  (`./router-daemon`, `./watchdog-daemon`). **Unchanged:** `Supervisor.ts`, `PipeServer.ts`,
  `PipeClient.ts`, `daemon.ts` (reused verbatim as the per-session **host**), `protocol.ts`, `kill.ts`.
- `@ist/terminal-backend`: `ConPtyBackend.spawnDaemon()` selects the entry by platform —
  **win32 → `watchdog-daemon`**, **non-win32 → `daemon` (byte-identical to before)**. Nothing else.

## Linux verification (done — no regression)
- conpty-supervisor: **39/39** (24 baseline + 15 new: SessionRegistry 6, Watchdog 4, Router
  integration 5) + `tsc` clean. The Router integration test proves route + persist + **"session
  SURVIVES router death and is REATTACHED on restart"** over real IPC + real ptys (hosts = real
  in-process PipeServer+Supervisor(bash) on unix sockets; router closed keepHosts:true then a fresh
  router boots over the same registry and re-adopts the live host).
- terminal-backend: **41/41** + `tsc` clean. session-guard **33**, patterns **10**,
  cli-prompt-inject **1**, sbot **99** — all GREEN.
- Cross-PROCESS survival (host as a separate OS process outliving the router process) is proven by
  the PoC (`conpty-daemon-survival-poc` Phase C, real win32 processes); the integration test proves
  the routing/registry/reattach machinery.

## Windows validation scenarios (detector — serial on the shared guest)
Run under native `C:\nvm4w\nodejs\node.exe` (ConPTY). Use TARGETED kills only.
1. **Boot & basic ops:** `ConPtyBackend` (win32, daemon mode) → `create` a session → verify a
   detached host process exists and `has/list/capture/send/kill` all work end-to-end.
2. **node-pty ConPTY host:** confirm the host spawns a real ConPTY pty (cmd.exe/pwsh) and
   `capture` renders the screen (fidelity per existing supervisor tests).
3. **Client-exit survival (regression):** the client process exits → session persists; a new client
   reconnects and `has` = true.
4. **★ Router death → session survives → reattach:** `taskkill /PID <routerPid>` (targeted) →
   assert the host process is still alive and its pipe answers; the **watchdog respawns the router**
   (~1s); new router **reattaches** → `has/capture` succeed, same pty (pre-kill marker still on
   screen). *(This is the headline new property.)*
5. **Watchdog respawn:** confirm a killed router is replaced with a new router PID by the watchdog.
6. **Full restart / recovery:** kill BOTH watchdog and router → next `ConPtyBackend` op
   `spawnDaemon`s the watchdog→router again → router **reattaches** persisted hosts → sessions
   recovered (registry at `%LOCALAPPDATA%\ist\supervisor\sessions.json`).
7. **Persistence correctness:** inspect `sessions.json` after create/kill (entry add/remove; atomic
   write via `.tmp`+rename).
8. **Kill session:** `kill` routes to host → host pty killed (`taskkill /T /F` via existing
   `windowsKill`) + host process exits (shutdown) + registry entry removed. If a host fails to exit,
   detector may `taskkill /T /F /PID <hostPid>` (targeted).

## Job Object (method D) — status
NOT implemented natively (needs a Win32 addon/FFI). The existing spike-verified **`taskkill /PID
<pid> /T /F`** tree-kill (`kill.ts::windowsKill`) is retained for targeted host teardown — sufficient
for correctness. **Recommended future hardening:** put each host in its own Job Object *without*
`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (survives console/handle close) and use the Job for clean
targeted tree-kill. Wire point: host spawn in `router-daemon.ts::spawnHost` (assign the child to a
Job) and `Router` kill (terminate the Job). Also consider promoting the **watchdog to a Windows
Scheduled Task / Service** (restart-on-fail) so the watchdog itself is supervised.

## Known limits / follow-ups
- `has()` returns **registry membership** (reattach-aware), not a per-call live ping — a host that
  dies silently between reattaches reads stale-true until the next router restart/reattach. If
  detector wants strict liveness, add an optional per-call ping in `Router` `has`.
- The **watchdog is a plain detached process**; if it dies there is no higher supervisor (→ Scheduled
  Task/Service recommendation above).
- Router↔host uses one cached `PipeClient` per session; many concurrent subscribers per session are
  supported but untested at scale on Windows.
- Windows named-pipe name derived from session name via `[^\w.-]→_`; verify no collision for the
  real isesh naming scheme.
- Local-only: dist built locally; NOT committed/published (owner batch pending).
