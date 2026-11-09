# State Architecture

Package: `@ist/istate` (formerly `@ist/sesh-state`), CLI: `istate`.

Release lines: `main` = 0.6+ published as `@ist/istate`. Branch `release/0.5` =
maintenance line of the old name `@ist/sesh-state` (0.5.x stable, tag `v0.5.0`;
no runtime deps, Microartic EULA, no `istate` bin), kept for consumers on
`@ist/sesh-state ^0.5`. Fixes there are published from that branch only.

> **Profile Chain Resolver is retired.** `profile-chain.ts`
> (`resolveProfileChain` / `getProfileChain`) and the `isesh state chain` command
> were removed together with profile inheritance (inherit-retire P3,
> `feat!: retire isesh state chain`). The previous design is in git history.

## Scopes

State is stored per scope and read from exactly one scope at a time:

| Scope | Location | Read with |
|-------|----------|-----------|
| session | `~/.ist/state/sessions/<sessionId>.json` | `isesh state list --scope session` |
| namespace (alias: `profile`) | `~/.ist/state/namespaces/<name>.json` (legacy read fallback: `profiles/<name>.json`) | `isesh state list --scope namespace --namespace <name>` |
| global | `~/.ist/state/global.json` | `isesh state list --scope global` |

The `namespace` scope (0.6.0) is the host-neutral generalisation of the former
`profile` scope; `'profile'` is still accepted as an input alias. Reads fall back
to the legacy `profiles/` file; the first write lazily copies it (and its
`.meta.json`) into `namespaces/` without deleting the legacy file. Listing and gc
use the union of both directories. Namespace env: `IST_STATE_NAMESPACE` >
`IST_PROFILE` > `LOGSESSION_PROFILE`.

Profile state belongs to that profile only — there is no parent chain to merge,
because profiles no longer inherit from one another. A session's role is not
state: it is declared by the profile's frontmatter `sessionRole`.

## Session-scope lifecycle (drop / rename)

A session scope = `sessions/<id>.json` + `sessions/<id>.meta.json`. Its
lifecycle belongs to istate, not to the session host: `isesh delete` /
`isesh rename` no longer delete or move these files (sesh
`state-decoupling.md` §3.2 a/b) and do not call istate — isesh has no
knowledge of state at all. After an isesh delete/rename the state simply stays;
if needed, the manager/user runs these commands directly:

| Command | Behaviour |
|---|---|
| `istate drop --session <id>` | Archive-first: every key → `archive/session/<id>.json` (+ meta, `state: archived`, `archivedAt`), then remove both live files. Durable keys → refuse unless `--force`. |
| `istate rename --session <old> <new>` | `rename(2)` value + meta into `<new>`. Existing `<new>` → refuse unless `--force`, which archives `<new>` (`archive/session/<new>.json`) first. |

Both require an explicit `--session`, reject path-like ids, and support
`--dry-run`. The archive is the same store gc stage 1 writes (shared
`archiveEntries` primitive, `src/meta.ts`), so archived entries are hard-deleted
by gc stage 2 after `ARCHIVE_RETENTION_DAYS` (30) or `gc --purge`.
Implementation: `src/session-scope.ts`.

## Read contract for other packages (`get --strict` / `--json`)

Other packages use istate through the **CLI only**; they do not import the
library (the registry needs auth, which breaks anonymous installs such as image
builds). To fail closed they need "no value" and "cannot read" to be different
results. Plain `get` cannot tell them apart (`readJsonObject` turns every failure
into `{}`), so `get --strict` adds exit codes: 0 found, 2 not found (ENOENT, key
absent, `null`/`""`), 1 read/parse error. `--json` gives the same result as one
JSON line. The strict path uses `readJsonObjectStrict` → `lookupState`
(`src/state.ts`), and every other read stays tolerant. It is opt-in so legacy
callers that expect exit 0 / `(undefined)` keep working. Full table: README
"`get` exit codes".
