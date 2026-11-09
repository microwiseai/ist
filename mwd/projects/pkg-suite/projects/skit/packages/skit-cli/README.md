# @microwiseai/skit

skit (Session Kit) is a vendor-neutral format and package manager for session kits: it defines the profiles, prompts, permission packs, state, hooks and CLI tools an AI agent session needs for a role, and installs and distributes them as one kit. Adapters apply kits to each agent, so any vendor can use them by providing an adapter; IST is one such adapter, connecting kits to Claude Code, Codex, Cursor and more.

Canonical definition: [docs/DEFINITION.md](docs/DEFINITION.md).

> The CLI command is `skit`; the npm package name is `@microwiseai/skit`.

## Installation

```bash
npm install -g @microwiseai/skit
```

**Requirements**: Node.js >= 18.0.0

## Usage

Run `skit --help` to see the full command list.

| Command | Alias | Description |
|---------|-------|-------------|
| `skit install <pkg>` | `i` | Install a skit package |
| `skit uninstall <pkg>` | `rm` | Uninstall a skit package |
| `skit list` | `ls` | List installed skit packages |
| `skit browse <org>` | | Browse an organization's skit packages |
| `skit info` | | Show info from the current skit.json |
| `skit pack` | | Pack the current directory into a .tgz |
| `skit publish` | `p` | Publish to the GitLab registry |
| `skit prompt` | | Kit-aware prompt management |
| `skit orphans` | | Find prompts/profiles not managed by any skit |
| `skit gitignore` | | Create/update a skit-default .gitignore |

### Installing packages

```bash
# Install from the GitLab registry
skit install @ist/qa-kit

# Install a specific version
skit install @ist/qa-kit@1.0.0

# Install from a local .tgz file
skit install ./my-kit-1.0.0.tgz

# Install from a local directory (development)
skit install .

# Verbose output / dry run
skit install @ist/qa-kit -v
skit install @ist/qa-kit --dry-run
```

### Global dependencies (`--deps`)

A kit's `dependencies.npm` and `components.clis` are installed globally. Before
installing, `skit install` prints a plan, and `--deps` controls what it does:

| Mode | Behavior |
|------|----------|
| `satisfied` (default) | Keep an installed global version that satisfies the declared range (semver, prereleases count). Install deps that are missing or out of range. |
| `missing` | Keep **any** installed version, even a prerelease or one outside the range. Install only absent deps (useful on a dev machine). |
| `all` | Reinstall every dep regardless of what is installed (the behavior up to 0.1.43). |
| `none` | Install no global deps; only profiles, prompts, states, packs and hooks are installed. Same as `--no-deps`. |

```bash
skit install @ist/tda-kit                        # default: --deps satisfied
skit install @ist/tda-kit --deps missing         # keep my dev builds
skit install @ist/tda-kit --skip-dep @ist/sesh   # never touch sesh (repeatable; CLI names work too)
skit install @ist/tda-kit --no-deps              # components only
skit install @ist/tda-kit --dry-run              # components + dep plan, nothing installed
```

Example plan:

```
global deps (mode: satisfied):
  = @ist/tda            0.1.8                    ^0.1.8   keep (satisfies) (newer in range: 0.1.9 — use --deps all)
  ~ @ist/sesh           0.9.0-dev.1790427711543  ^0.8.2   CHANGE 0.9.0-dev.1790427711543 → ^0.8.2  ⚠ downgrade, prerelease → stable
  + @ist/loggable-cli   (absent)                 ^0.1.17  install
  - @ist/messenger-cli  0.4.0                    ^0.5.0   skip (--skip-dep)
  ⚠ @ist/sesh: 0.9.0-dev.1790427711543 would be replaced by ^0.8.2 — use --deps missing or --skip-dep @ist/sesh to keep it
```

- To detect installed versions, skit runs `npm root -g` once and reads `<root>/<name>/package.json`. It does not spawn npm once per dependency.
- When a change is a **downgrade** or replaces a **prerelease with a stable** version, an interactive terminal asks y/N for each such dep. The default N keeps the installed version. Non-TTY runs and `--yes` only print the warning.
- `--dry-run` fetches a remote kit into a temporary staging directory to read its `skit.json`. Dry-run is the only time skit queries the registry for the `newer in range` hint.

### Uninstall / list / browse / info

```bash
skit uninstall @ist/qa-kit        # or: skit rm @ist/qa-kit
skit list                         # or: skit ls
skit list --json
skit browse @ist                  # list an org's skit packages
skit browse @ist --json
skit info                         # show the current skit.json info
skit info --json
```

### Prompt management

Browse and print the prompts provided by installed kits directly with `skit` (no need to go through `sesh`).

```bash
# List prompts (grouped by kit)
skit prompt list                  # or: skit prompt ls
skit prompt list --json
skit prompt list -a               # all scopes (global + profile) + unmanaged
skit prompt list -p <profile>     # a specific profile scope

# Print prompt content
skit prompt show <name>
skit prompt show <name> --raw        # raw content without the kit header
skit prompt show <name> -p <profile> # from a specific profile scope
```

### Orphans (cleaning up unmanaged files)

```bash
skit orphans                      # find unmanaged prompts/profiles
skit orphans --json
skit orphans --dry-run            # show what would be deleted
skit orphans -i                   # interactively select files to delete
skit orphans --clean --force      # delete all without confirmation
```

### Pack / publish

```bash
skit pack                         # pack into a .tgz
skit pack -o ./dist               # set output directory
skit pack --dry-run               # preview included files

skit publish                      # publish to GitLab (alias: skit p)
skit publish --bump patch         # 0.1.0 -> 0.1.1
skit publish --bump minor         # 0.1.0 -> 0.2.0
skit publish --bump major         # 0.1.0 -> 1.0.0
skit publish --dry-run
```

### Generating .gitignore

```bash
skit gitignore                    # create/update a skit-default .gitignore
skit gitignore -f                 # overwrite the existing file
```

## skit.json structure

```json
{
  "name": "@ist/my-kit",
  "version": "1.0.0",
  "description": "My awesome session kit",
  "type": "skit",
  "files": ["**/*"],
  "exclude": ["*.test.ts"],
  "dependencies": {
    "cli": [
      {
        "name": "git-nested",
        "install": "glpkg install @microature/git-nested -g",
        "check": "git-nested --version",
        "optional": true
      }
    ],
    "skit": {
      "@ist/base-kit": "latest"
    }
  },
  "components": {
    "profiles": [
      { "name": "my-profile", "file": "profiles/my-profile.md" }
    ],
    "prompts": [
      { "name": "my-prompt", "file": "prompts/my-prompt.md" }
    ],
    "packs": [
      { "name": "my-pack", "file": "packs/my-pack.json" }
    ],
    "clis": [
      { "name": "mycli", "package": "@ist/mycli" }
    ]
  },
  "install": {
    "profiles": "~/.ist/profiles/",
    "prompts": "~/.ist/prompts/global/",
    "pre": ["echo 'Installing...'"],
    "post": ["echo 'Done!'"]
  }
}
```

### `dependencies` field

| Field | Description |
|-------|-------------|
| `cli` | CLI tool dependencies (any package manager: glpkg, npm, pip, etc.) |
| `cli[].name` | Tool name (for display) |
| `cli[].install` | Install command |
| `cli[].check` | (optional) Check command — skips install if it succeeds |
| `cli[].optional` | (optional) If true, continue even if install fails |
| `skit` | Other skit package dependencies |

## Default install paths

| Component type | Default path |
|----------------|--------------|
| profiles | `~/.ist/profiles/` |
| prompts | `~/.ist/prompts/global/` |
| states | `~/.ist/state/profiles/` |
| packs | `~/.sesh/permission-packs.json` (merged) |

## Using as a library

```ts
import { /* ... */ } from "@microwiseai/skit/lib";
```

```ts
import { installSkit } from "@microwiseai/skit/lib";

const result = await installSkit("@ist/tda-kit", {
  deps: "missing",            // 'satisfied' (default) | 'missing' | 'all' | 'none'
  skipDeps: ["@ist/sesh"],
  // skipDependencies: true   // deprecated alias for deps: 'none'
  confirmChange: (entry) => false, // optional: decline risky (downgrade / prerelease→stable) changes
});
result.depPlan; // [{ name, range, installed?, action: 'keep'|'install'|'change'|'skip', reason, kind, warnings? }]
```

- `main`: `./dist/lib.js`
- `exports`: `.` (CLI entry), `./lib` (library entry)

## Development

```bash
npm install        # install dependencies
npm run build      # compile TypeScript
npm run dev        # watch mode
npm test           # run tests (vitest)
npm run test:run   # run tests once
```

## License

MIT
