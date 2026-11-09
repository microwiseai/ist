# @ist/sbot

Permission-prompt bot for smon. sbot reads a worker session's permission dialog,
runs the safety check, and when needed asks an approver (judge) Claude session
for a decision: approve, deny or escalate.

## Install

```sh
npm install -g @ist/sbot     # or let smon install it as a dependency
```

### Required one-time setup (since 2.6.5)

Approver sessions run in a fixed, neutral folder: `~/.ist/sbot/workspace`.
Claude Code asks whether to trust a folder the first time it starts there, and
sbot **never accepts that dialog itself**. The machine's owner must accept it
once, by hand:

```sh
sbot approver-setup          # opens Claude in ~/.ist/sbot/workspace
                             # → choose "Yes, I trust this folder", then type /exit
sbot approver-setup --check  # exit 0 = trusted, exit 1 = not yet
```

- Trust is not inherited from parent folders, so this is needed on every
  machine, even if your home or project folders are already trusted.
- Until it is done, every bot judgment escalates to a human with the reason
  `approver session shows a folder trust dialog — request not sent; … run
  \`sbot approver-setup\` once …`.
- After setup, close any approver still showing the trust screen:
  `tmux kill-session -t ist--sbot-<worker>-approver`. smon starts a new one.
- sbot only reads Claude's state file (`$CLAUDE_CONFIG_DIR/.claude.json` or
  `~/.claude.json`). It never writes it.

### Checking from code (smon-cli, doctor scripts)

```ts
import { approverWorkspace, approverWorkspaceTrusted } from '@ist/sbot';

const trusted = approverWorkspaceTrusted(); // true | false | null (cannot tell)
if (trusted !== true) {
  console.warn(`sbot approver folder ${approverWorkspace()} is not trusted — run: sbot approver-setup`);
}
```

- `approverWorkspace()` returns the folder path. It creates the folder (mode
  0700) if it is missing.
- `approverWorkspaceTrusted(dir?)` is read-only. It returns `null` when
  Claude's state file is missing or cannot be read.

## Changes

See [CHANGELOG.md](./CHANGELOG.md).
