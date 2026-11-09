# Changelog

## 0.6.0

Stable release. Dependencies: `@ist/sesh-core` `^0.6.0`, `@ist/sesh-session` `^0.7.0` (stable ranges; were exact betas).

### BREAKING CHANGES

- **State decoupling.** `@ist/sesh-state` is no longer a dependency.
  - `{{var}}` placeholders are filled from session config variables only; state
    values are no longer merged in. Unresolved placeholders are left as-is.
  - `getPromptWithState` is renamed `getPromptWithVariables` (config-only).
  - Session identity (`getCurrentSessionId` / `getCurrentProfile`) now comes
    from `@ist/sesh-core` (same logic).

### Removed
- `SKIT_ENV` prompt filtering (skit-decoupling P3). `listPrompts('global')` and `getPromptWithFallback` no longer read `~/.ist/envs/*.json` or `~/.ist/installed-kits.json`; all global prompts are returned regardless of `SKIT_ENV`.
- `isesh prompt list` no longer prints the `skit prompt list` tip to stderr.
