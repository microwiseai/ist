# @ist/session-classifier

Open/Closed, **pluggable** session-role classifier. New cases are added by
registering classifiers (in-process) or by listing external plugin packages in a
config file — **never** by editing the core resolver.

## Contract (SSOT)

```ts
type SessionClassifier = (session: Session) => {
  sessionRole?: string;
  group?: string;
  label?: string;
  priority?: number;
} | null;
```

A classifier returns a match, or `null` to abstain.

## Public API

```ts
import {
  resolveRole,                 // (session, classifiers?) => string | undefined
  getClassifiers,              // () => RegisteredClassifier[]  (live registry)
  registerClassifier,          // (RegisteredClassifier) => void
  resetClassifiers,            // () => void   (back to built-ins)
  builtinClassifiers,          // () => RegisteredClassifier[]
  loadClassifiersFromConfig,   // (configPath?, opts?) => Promise<RegisteredClassifier[]>
  createProfileRoleClassifier, // ({ profilesDir? }) => SessionClassifier
  profileRoleClassifier,       // SessionClassifier (reads ~/.ist/profiles)
  legacyProfileClassifier,     // SessionClassifier (tda-worker/tda-manager fallback)
  resolveProfileSessionRole,   // (profileName, profilesDir?) => string | undefined
  parseFrontmatter,            // (md) => Record<string,string> | null
  defaultProfilesDir,
  defaultConfigPath,
} from '@ist/session-classifier';

const role = resolveRole({ profile: 'qa-code' }); // => 'worker'
```

### `resolveRole(session, classifiers?)`

Runs the registered classifiers, ranks every non-null match by effective
priority (`match.priority ?? registration.priority ?? 0`, highest first, ties
keep registration order) and returns the top match's `sessionRole`, or
`undefined` if none matched. A classifier that throws is treated as abstaining
(fail-soft).

## Built-in classifiers

| Name | Priority | Behavior |
|------|---------:|----------|
| `profileRoleClassifier` | 100 | Locate `~/.ist/profiles/<session.profile>.md`, resolve the inheritance chain, and return `{ sessionRole }` from the first profile that declares `sessionRole`. |
| `legacyProfileClassifier` | 10 | Fallback name mapping: `tda-worker → worker`, `tda-manager → manager`. Lower priority, so a resolved `sessionRole` always wins. |

### Profile inheritance

The profile chain is followed via **either** `extends` **or** the newer
`profile-inherits` frontmatter key (both supported; `profile-inherits` wins if
both are present). Example:

```md
---
name: worker-base
sessionRole: worker
---
```
```md
---
name: qa-code
extends: worker-base   # or: profile-inherits: worker-base
---
```
`resolveRole({ profile: 'qa-code' })` → `'worker'`.

## Config-file plugin registry

**Default path:** `~/.ist/classifiers.json`

**Format:**

```json
{
  "classifiers": [
    "@acme/role-classifier",
    "/abs/path/to/plugin.mjs",
    "./relative/to/this/config/plugin.mjs"
  ]
}
```

Each entry is a module specifier (bare npm name, absolute path, or path relative
to the config file). Load + register with:

```ts
await loadClassifiersFromConfig(); // uses ~/.ist/classifiers.json
```

**A plugin module** should export any of:

```ts
export const classifier: SessionClassifier;          // single
export const priority = 50;                           // optional default priority
export const name = 'my-classifier';                  // optional label
// or
export const classifiers: RegisteredClassifier[];     // many
// or `export default` of either of the above
```

**Fail-soft guarantee:** a missing file, malformed JSON, an unresolvable plugin,
or a plugin that throws on import are all logged and skipped.
`loadClassifiersFromConfig` never throws.

## Build & test

```bash
npm install
npm run build   # tsc -> dist/
npm test        # vitest run
```

## License

SSPL-1.0
