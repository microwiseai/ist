# @ist/sesh (`isesh`)

Session configuration CLI for the IST ecosystem: create/start/list/rename sessions, session
prompts and profiles. Terminal sessions run on `@ist/terminal-backend` (tmux on Linux/macOS,
ConPTY supervisor on Windows).

```bash
isesh start my-project -p tda-worker -w ~/projects/my-app
isesh list
isesh rename old-name new-name
isesh attach my-project      # passthrough to loggable
isesh stop my-project
isesh --help                 # all commands
```

## Supervisor (Windows / ConPTY control plane)

On Windows, terminal sessions are hosted by a shared ConPTY supervisor (router + watchdog).
`isesh supervisor shutdown` stops it:

```bash
# Restart the control plane only — running sessions survive (default; use after an upgrade)
isesh supervisor shutdown
isesh supervisor shutdown --scope control

# Kill EVERY session of the supervisor (all namespaces), then stop router + watchdog
isesh supervisor shutdown --scope all --yes
```

| Option | Meaning |
|--------|---------|
| `-s, --scope <control\|all>` | `control` (default) or `all` |
| `-y, --yes` | Required for `--scope all` when not on an interactive terminal (a TTY asks `[y/N]`) |
| `--timeout <ms>` | Call timeout |

The command never starts a supervisor: when none is running it prints
`Supervisor is not running` and exits 0. On tmux hosts there is normally no supervisor.
`--scope all` needs a daemon with the `shutdown.scope` feature (conpty-supervisor 0.5+);
an older daemon fails with `CapabilityUnsupported` instead of silently doing `control`.

Exit codes: `0` done / nothing running, `1` invalid option, declined confirmation, or failure.
