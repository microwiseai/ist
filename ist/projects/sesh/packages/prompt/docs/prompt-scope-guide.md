# Prompt Scope System Guide

`isesh prompt` manages markdown prompt templates stored under `~/.ist/prompts/`.
Prompts are organized into three **scopes**, each with its own directory and use case.

## Scopes

| Scope | Directory | Description |
|---------|--------------------------------------|----------------------------------------------|
| global | `~/.ist/prompts/global/` | Shared across all sessions and profiles |
| profile | `~/.ist/prompts/profiles/<name>/` | Tied to a specific profile |
| session | `~/.ist/prompts/sessions/<id>/` | Tied to a specific session |

### Global Scope

Global prompts are available everywhere. They are the default scope for all commands.
Typically installed by skit-cli kits or created manually.

```bash
# List global prompts
isesh prompt list

# Add a global prompt
echo "Your content" | isesh prompt add my-prompt

# Show a global prompt
isesh prompt show my-prompt --scope global
```

### Profile Scope

Profile prompts are available to all sessions that use a given profile.
This is the primary mechanism for distributing role-specific prompts via skit-cli.

```bash
# List prompts for a profile
isesh prompt list --scope profile -p qa-analyzer

# Add a prompt to a profile
echo "Check content" | isesh prompt add check-build --scope profile -p qa-analyzer

# Show a profile prompt
isesh prompt show check-build --scope profile -p qa-analyzer
```

### Session Scope

Session prompts are local to a single session. Use them for one-off or temporary prompts.

```bash
# List prompts for current session
isesh prompt list --scope session

# List prompts for a specific session
isesh prompt list --scope session -s my-session

# Add a prompt to the current session
echo "Session-local content" | isesh prompt add scratch --scope session
```

## Fallback Resolution

When using `isesh prompt show <name>` **without** the `--scope` flag, the system
searches through scopes in priority order:

```
session -> profile -> global
```

1. **Session** prompts are checked first (using `IST_SESSION` or `-s` flag)
2. **Profile** prompts are checked next (using `IST_PROFILE` or `-p` flag)
3. **Global** prompts are checked last

This means a session-level prompt can override a profile or global prompt of the same name,
and a profile-level prompt can override a global prompt.

```bash
# Uses fallback: looks in session, then profile, then global
isesh prompt show infra

# Forces a specific scope (no fallback)
isesh prompt show infra --scope global
```

## Merged Listing

Use `-v` (verbose) to see prompts from all scopes at once, with scope labels:

```bash
isesh prompt list -v
```

Output shows each prompt with its resolved scope:

```
infra (global)
check-build (profile)
scratch (session)
```

If the same prompt name exists in multiple scopes, only the highest-priority one
(session > profile > global) appears in this merged view.

## Environment Filtering (SKIT_ENV)

Global prompts can be filtered by the `SKIT_ENV` environment variable.
When set, only prompts belonging to kits listed in the env definition
(`~/.ist/envs/<env>.json`) are visible. Profile and session prompts are
not affected by this filter.

## Installing Profile Prompts via skit-cli

Profile-scoped prompts are typically installed by skit-cli kits.
A kit's `skit.json` manifest declares which prompts go to which profile scope.

### Real-World Example: qa-kit

The `qa-kit` package installs check prompts into the `qa-analyzer` profile scope:

```
~/.ist/prompts/profiles/qa-analyzer/
  check-build.md
  check-deps.md
  check-docs.md
  check-gitdot.md
  check-ssot.md
  check-structure.md
  check-tests.md
  generate-report.md
```

Any session with `profile: qa-analyzer` automatically has access to these prompts
via fallback resolution:

```bash
# In a session with profile=qa-analyzer, this resolves from profile scope
isesh prompt show check-build

# Explicitly target the profile scope
isesh prompt show check-build --scope profile -p qa-analyzer
```

## Prompt File Format

Prompts are stored as `.md` files with optional YAML frontmatter:

```markdown
---
description: Short description of the prompt
when: Trigger condition or usage hint
tags: tag1, tag2
---

# Prompt Title

Your prompt content here.
Supports {{variable}} substitution from session state and config.
```

- Files starting with `_` are ignored during listing.
- Subdirectories are supported (e.g., `checks/build.md` becomes prompt name `checks/build`).

## Quick Reference

| Task | Command |
|------|---------|
| List global prompts | `isesh prompt list` |
| List profile prompts | `isesh prompt list --scope profile -p <name>` |
| List session prompts | `isesh prompt list --scope session` |
| List all (merged) | `isesh prompt list -v` |
| Show with fallback | `isesh prompt show <name>` |
| Show from scope | `isesh prompt show <name> --scope <scope>` |
| Show raw (no vars) | `isesh prompt show <name> --raw` |
| Add to scope | `echo "..." \| isesh prompt add <name> --scope <scope>` |
| Delete from scope | `isesh prompt delete <name> --scope <scope>` |
