# Changelog — @ist/core

## [0.4.0] — Unreleased

### BREAKING CHANGES

- **`Profile.extends`, `Profile.profileInherits` and `Profile.inheritedPrompts`
  are removed.** Profile inheritance is retired and nothing reads these fields
  anymore. Code that reads or sets them no longer type-checks against 0.4.0.
- **The `getDefaultConfig` re-export is removed.** `@ist/terminal-display`
  0.5.x no longer has it, so it was already `undefined` at runtime. No
  consumer imports it from `@ist/core`. (Also removed in 0.3.11.)

### Dependencies

- `@ist/terminal-display` is raised from `^0.2.0` to `^0.5.1` (also in 0.3.11).

### Features

- **`Profile.sessionRole?: string` is added.** This is the one place the
  session role type is declared (single source of truth). It is a free-form
  string with no kit-specific meaning; core does not interpret its values.
  Downstream packages (for example `@ist/loggable-core`'s
  `ProfileWithProperties`) should use this field instead of declaring their
  own. The field belongs to each profile and is never inherited.

### Chores

- A kit-specific name was removed from the `Profile.job` JSDoc.
