# smon-kit — Permission Overlay Design

Strategy X: the base `@ist/tda-kit` profile ships **without** any `smon`
execution permission (`Bash(smon:*)`, `Bash(speek:*)`, `Bash(swait:*)` were
removed from `profiles/tda-manager.md` front-matter). This free add-on re-grants
them on install so the user can actually run `smon`.

## What the base kit omits

`@ist/tda-kit` `profiles/tda-manager.md` front-matter `allowedTools` no
longer contains:

- `Bash(smon:*)`   — smon daemon (watch/status/stop/reconnect/list)
- `Bash(speek:*)`  — smon-family notify helper (was dangling/unused, smon-owned)
- `Bash(swait:*)`  — smon-family wait helper (was dangling/unused, smon-owned)

## What this add-on restores (on install)

Declared in `skit.json` → `profilePermissions.tda-manager`:

```json
"profilePermissions": {
  "tda-manager": ["Bash(smon:*)", "Bash(speek:*)", "Bash(swait:*)"]
}
```

Intended installer semantics (NOT yet implemented in skit-cli — see Open Items):
on `skit install @ist/smon-kit`, the installer merges these entries into the
installed `tda-manager` profile's `allowedTools` (idempotent union), and removes
them again on `skit uninstall @ist/smon-kit`.

## Runtime packages

Prompt text alone (`smon-usage`) is useless without the `smon` binary. Installing
this free add-on brings the runtime packages listed in `skit.json` →
`runtime.entitlements`: `@ist/smon-cli`, `@ist/smon-core`, `@ist/smon-approval`.

## Graceful degradation (base kit, add-on absent)

- The base profile only *references* `skit prompt show smon-usage 2>/dev/null`;
  when this add-on is absent the command prints nothing and exits non-zero,
  which the profile already treats as "expected, not an error".
- No `Bash(smon:*)` grant exists in the base kit, so even if the model typed a
  `smon` command it is blocked at the permission gate — no dangling grant, no
  crash, monitoring falls back to `ilogsession tail`.

## Open Items (need decision / skit-cli support)

1. `profilePermissions` and `runtime` are **proposed** manifest fields. Confirm
   skit-cli reads/applies them; if not, this overlay must be applied by an
   install hook or by skit-cli feature work.
2. `requires: @ist/tda-kit` — base kit is now fully free (tda-kit-free is
   deprecated/retired).
3. Uninstall path must strip the granted perms to keep the base profile clean.
