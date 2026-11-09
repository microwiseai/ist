# Profile Loading Architecture

> **Profile inheritance is retired** (inherit-retire P3/P4, 2026-09). The former
> `profile-inherits` / `extends` keys, `resolveInheritance()` and
> `inheritedPrompts` no longer exist. The previous design is kept in git history
> and in [ADR-001](./decisions/001-inherited-prompts.md) (superseded).

## Overview

`FileSystemRegistry.loadProfile(name)` reads `~/.ist/profiles/<name>.md`, parses
its YAML frontmatter + body, and returns the profile **exactly as parsed** — no
parent lookup, no prompt or `job` merging. Every profile is self-contained.

```mermaid
flowchart LR
    F["~/.ist/profiles/&lt;name&gt;.md"] --> P["profileFrontmatter parse"] --> O["Profile (as declared)"]
```

## Session role

A profile's role is its own frontmatter `sessionRole` (`worker` | `manager`) —
the single source of truth (ADR-0001 in `packages/arch-lint`, enforced by
`arch-lint ssot-role`). The legacy `tdaRole` key is no longer read.

```yaml
# ~/.ist/profiles/code-worker.md
---
name: code-worker
sessionRole: worker
---
You are a worker agent. Follow manager instructions.
Focus on code quality.
```

A profile that should behave "like" another one copies the needed content and
declares its own `sessionRole`; there is no inheritance.

## API

```typescript
const profile = registry.loadProfile('code-worker');
// → { name: 'code-worker', sessionRole: 'worker', systemPrompt: '...' }

// `raw` is accepted for signature compatibility and has no effect.
registry.loadProfile('code-worker', { raw: true });
```
