# Changelog

## 0.2.4 — 2026-11-07

Stable release. Includes 0.2.4-dev.1793954840856 and the change below.

### Changed
- With no `IST_MODE`, no `mode` in `~/.ist/config.json` and no localhost `DETECTION_SERVER`, the
  mode is now `production` instead of an exception (owner decision 2026-11-07; reverses only this
  throw from 44505c9). `smon watch` used to die on this in a new environment. Nothing is printed.
  A config file without `mode` gets the same default.
- Not changed: `createProvider` / `setMode` still throw on an invalid mode; an invalid `IST_MODE` or
  config `mode` still warns and uses production (as before); an unknown browser host is still not
  production.

### Fixed
- Windows: `~/.ist/config.json` was resolved from `process.env.HOME`, which Windows does not set, so
  the path became cwd-relative (`.ist/config.json`), the config was never found and `getProvider()`
  failed with "Could not determine connection mode". The path now comes from `os.homedir()`
  (`USERPROFILE` on Windows; still `$HOME` on POSIX) and is resolved per call.
- `saveConfig` creates `~/.ist` recursively and writes atomically (temp file + rename).

### Added
- `getUserConfigPath()` — the resolved `~/.ist/config.json` path (used by the agent's first-run setup).

In 0.2.4-dev.1793954840856 a config without `mode` (and no `IST_MODE`) still threw; 0.2.4 uses
production (see Changed).

## 0.2.3 — 2026-11-03

Stable release of the staging-v2 host mapping (owner decision via dash-mgr): the dashboard on
`ist-monitor-staging-v2.pages.dev` repins to this version so Statistics/Devices use the staging
endpoints instead of localhost. Promoted from 0.2.2-dev.1793695235015 (no code change since).

### Fixed
- `getModeFromHostname`: map `ist-monitor-staging-v2.pages.dev` (dashboard paywall staging host) to
  `'staging'` (`STAGING_DEFAULTS`). Previously it hit the fail-loud branch and returned `'local'`, so
  Statistics/Devices on that host called `localhost:3100`/`localhost:3300`. Exact match only — deploy
  previews (`*.ist-monitor-staging-v2.pages.dev`) are not accepted, same as the existing staging host.
