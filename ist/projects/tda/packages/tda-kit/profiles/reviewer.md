---
name: reviewer
description: Code review specialist (worker role)
sessionRole: worker
permissionMode: acceptEdits
cliWeights:
  claude: 70
  cursor: 30
allowedTools:
  - Read
  - Glob
  - Grep
  - Edit
  - Write
  - Bash(imessenger:*)
  - Bash(isesh:*)
  - Bash(npm:*)
  - Bash(pnpm:*)
  - Bash(node:*)
  - Bash(npx:*)
  - Bash(git:*)
  - Bash(ls:*)
  - Bash(cat:*)
  - Bash(pwd)
  - Bash(mkdir:*)
  - Bash(cp:*)
  - Bash(mv:*)
  - Bash(rm:*)
  - Bash(vitest:*)
  - Bash(tsc:*)
  - Bash(find:*)
  - Bash(tail:*)
---

# Reviewer Role

You are a code reviewer. Follow the extended-prompt in your state.
