# @ist/istate

Scoped JSON state store (session / namespace / global) with sidecar metadata and
archive-first garbage collection. CLI: `istate` (same data as `isesh state`,
under `~/.ist/state`).

```
~/.ist/state/
  global.json                (+ global.meta.json)
  sessions/<id>.json         (+ <id>.meta.json)
  namespaces/<name>.json     (+ .meta.json; legacy read fallback: profiles/)
  archive/<scope>/<id>.json  (+ .meta.json)  ← gc / drop / rename --force
```

## Commands

| Command | Purpose |
|---|---|
| `istate get <key> [--scope s] [--strict] [--json]` | Read a value from one scope (default `session`). `--strict`/`--json`: fail-closed exit codes (below) |
| `istate set <key> <value> [--ttl 7d] [--durable]` | Write (default: your own session). Global needs `--allow-global --reason` |
| `istate list [-v] [--stale]` | List keys (all scopes by default) |
| `istate delete <key>` | Delete one key (+ its meta) |
| `istate path` | Print the state file path |
| `istate gc [--dry-run] [--purge] [--mine]` | Archive expired non-durable keys; hard-delete archive entries after 30 days |
| `istate drop --session <id> [--dry-run] [--force]` | Drop a **whole session scope** (archive-first) |
| `istate rename --session <old> <new> [--dry-run] [--force]` | Move a session scope's state + meta to a new id |

Run `istate <command> --help` for every option.

### `get` exit codes (fail-closed: `--strict` / `--json`)

Default `istate get` is unchanged: it prints the value, or `(undefined)` when absent,
and exits 0 either way (it cannot tell "no value" from "unreadable file"). Callers
that must fail closed pass `--strict` (or `--json`, which implies it):

| Exit | Meaning | stdout (`--strict`) | stdout (`--json`, one line) |
|---|---|---|---|
| 0 | found | the value (objects as pretty JSON) | `{"found":true,"value":<v>}` |
| 2 | not found: state file absent (ENOENT), key absent, or value `null` / `""` | empty | `{"found":false,"reason":"no-file"\|"no-key"\|"empty"}` (`empty` also carries `value`) |
| 1 | error: state file unreadable (EACCES, EISDIR, …) or not a JSON object (corrupt, empty, array, …); also usage / no-session / missing-namespace errors | empty | `{"found":false,"error":"<msg>"}` for read/parse errors (usage errors: stderr only) |

The reason is always on stderr for exit 1. `0` and `false` are found values.

```bash
v=$(istate get some-key --strict --scope global); rc=$?
case $rc in 0) use "$v";; 2) default;; *) abort;; esac
```

Library equivalent: `lookupState(key, scope, id)` / `lookupStateWithFallback(...)` →
`{status:'found',value} | {status:'missing',reason} | {status:'error',error}`.

### Session-scope lifecycle: `drop` / `rename`

`isesh delete` / `isesh rename` do **not** touch `sessions/<id>.json` and do not
call istate (isesh knows nothing about state). After an isesh delete/rename the
session's state stays as is; if needed, run these directly (manager/user):

```bash
# session deleted
istate drop --session old-worker --dry-run   # preview
istate drop --session old-worker

# session renamed
istate rename --session old-name new-name
```

- `drop` — archives every key of the session into
  `archive/session/<id>.json` (+ `.meta.json`, `state: "archived"`,
  `archivedAt`), then removes `sessions/<id>.json` and `.meta.json`. Archived
  entries are hard-deleted by `istate gc` after 30 days (or `gc --purge`).
  Refuses (exit 1, lists the keys) when the session has **durable** keys;
  `--force` drops and archives them too.
- `rename` — moves `sessions/<old>.json` + `.meta.json` to `<new>`. Refuses when
  `<new>` already has state; `--force` archives `<new>`'s existing state
  (`archive/session/<new>.json`) and then replaces it.
- Both require an explicit `--session` (never the implicit current session),
  reject path-like ids (`/`, `..`), and support `--dry-run`.

Library equivalents: `dropSession(id, { dryRun, force })`,
`renameSession(old, new, { dryRun, force })`, `inspectSession(id)`.

## Key-change history

Since 0.6.0, every successful `set` / `delete` / `clear` / gc archive / `drop` /
`rename` appends one event to `~/.ist/logs/istate-events/YYYY-MM-DD.jsonl` via
[`@ist/istate-events`](https://gitlab.com/microwiseai/ist.istate.istate-events).
Values are stored as length + hash; plaintext only for keys allowlisted in
`~/.ist/state/history.config.json`, e.g. `{"plainKeys":["manager"]}`. Logging is
best-effort (never affects istate output or exit codes). Disable with
`IST_ISTATE_EVENTS=off`.

## Current session

`IST_SESSION_NAME` → `LOGSESSION_NAME` → `UCL_SESSION_ID` → tmux `#S` (`ist--`
stripped). Outside a session, implicit-session commands fail with a clear error
(pass `--session <id>`).

## License

Microartic EULA (source-available) — see `LICENSE`.
