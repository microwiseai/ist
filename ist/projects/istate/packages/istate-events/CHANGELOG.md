# Changelog

## 0.1.1 — 2026-10-25

- Additive v:1 field `cause?: 'clear' | 'gc' | 'ttl'` on `set` / `unset` events
  (`IstateCause`, `ISTATE_CAUSES`). Marks keys removed by `clearState` or gc rather
  than an explicit delete. An unknown `cause` makes the input invalid (dropped).
  Readers type it as `IstateCause | string` and pass unknown values through.

## 0.1.0 — 2026-10-25

First stable release (owner approved). Repo: gitlab.com/microwiseai/ist.istate.istate-events.

### Initial content (was 0.1.0-dev.0, never published)

Initial package (switchboard request R7 / R11 style).

- Event schema v:1 (`set` / `unset` / `drop` / `rename`, scope `session` / `namespace` /
  `global`), values as UTF-8 len + 16-hex sha256; plaintext only for allowlisted keys.
- Allowlist config `~/.ist/state/history.config.json` (`plainKeys`), default `[]`,
  never throws (`readHistoryConfig`).
- Best-effort writer `IstateEventLog` / `recordIstateEvent`: never throws, no locks or
  queues; retention 30 days, 5 MB/day, 50 MB total; prune once per UTC day via marker.
- Tolerant streaming reader `readIstateEvents({ from, to, id, key, onSkip })`.
- CommonJS build, zero runtime dependencies.
