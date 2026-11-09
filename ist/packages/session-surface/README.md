# @ist/session-surface-poc

**PoC: `ISessionSurface` DIP — surface a session name in the IDE's terminal panel/tab.**

A **separate axis** from the `@ist/terminal-backend` engine DIP. The engine (`ITerminalBackend`,
chosen by OS) owns *create/capture/send-keys*; this surface (`ISessionSurface`, chosen by **IDE
environment**) owns *make the session name visible in the IDE*. Surfacing a name is IDE-specific and
can't be folded into the engine — so it gets its own DIP + environment router (owner ruling
`decision-session-surface-dip`).

```
ITerminalBackend :  OS   → tmux | conpty
ISessionSurface  :  IDE  → vscode | noop | (separate-ui / other-ide slots)
```

## What this PoC proves

1. **Environment detection** (`detectVSCode`) — STRONG/WEAK/INSTALL signal tiers → `high|medium|low|
   none` confidence, with tested **false-positive** (leaked `VSCODE_PID`) and **false-negative**
   (env stripped, settings.json only) cases. → `evidence/detection-report.json`.
2. **VSCodeSurface** — the two proven label methods from `../terminal-labels-poc` method A:
   **runtime** `Terminal: Rename`→`overrideName` (①②③ ✅, preferred) and **provision**
   `terminal.integrated.profiles` key=label (provisioning-time). Provisioning is reproduced locally
   → `evidence/settings-profiles-applied.json`; runtime live-reflection is cited from
   `../terminal-labels-poc/architecture/evidence/A/rename-0{1,2,3}-*.png`.
3. **NoopSurface** (transparent unsupported, no fallback) + **slots** (`SeparateUISurface`,
   `makeIdeSlot`/`JetBrainsSurface`) proving the DIP admits more IDEs / UI models with zero interface
   change.
4. **`pickSessionSurface`** — env router (VSCode → VSCodeSurface, else NoopSurface; no fallback chain).

See **[`architecture/session-surface-dip.md`](./architecture/session-surface-dip.md)** for the frozen
interface, detection table, slot design, and the isesh **wiring sketch** (next step — not wired).

## Run

```bash
npm install
npm test     # 21 tests; regenerates evidence/detection-report.json + settings-profiles-applied.json
npm run build
```

## Status

✅ PoC complete, interface **frozen for review**. **No mainline wiring** (PoC-first). Local-only.

## License

MIT
