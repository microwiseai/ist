# imessenger Examples

Real-world scenarios for using imessenger to delegate tasks.

## Scenario 1: Code Search

Ask a worker to find something in the codebase:

```bash
# Start a worker session first (using isesh)
isesh start search-worker -p tda-worker -d

# Send search task
imessenger send search-worker "Find all files that import 'lodash' and list them"
```

## Scenario 2: File Analysis

Delegate file reading and analysis:

```bash
imessenger send worker-1 "Read src/config.ts and summarize what configurations are available"
```

## Scenario 3: Multiple Workers

Coordinate multiple workers for parallel tasks:

```bash
# Start workers
isesh start frontend-worker -p tda-worker -d
isesh start backend-worker -p tda-worker -d

# Send tasks (send returns once delivered, so the workers run in parallel)
imessenger send frontend-worker "Check for unused CSS classes"
imessenger send backend-worker "Find all API endpoints"
```

## Scenario 4: Answering a Permission / Selection Dialog

When `send` to a worker exits 5, nothing was typed and nothing redelivers the message.

```bash
# 1. Read the dialog
imessenger pending worker-1 --full
```

```text
Bash command
  npm test
Do you want to proceed?
❯ 1. Yes
  2. Yes, and don't ask again for npm test commands
  3. No, and tell Claude what to do differently (esc)
```

```bash
# 2a. Your decision, simple pick: press the one key, with no Enter
imessenger send worker-1 1 --no-enter

# Then send your message again
imessenger send worker-1 "Next: fix the failing test"
```

```bash
# 2b. Your decision, but it needs words: interrupt, then explain
imessenger cancel worker-1
imessenger send worker-1 "Don't run the migration on prod; use the staging DB and continue"
```

If the decision is not yours, report to your upper manager and leave the dialog open.

Option with a letter key (Codex, Cursor):

```text
› 1. Yes, proceed (y)
  2. No (n)
```

```bash
imessenger send worker-1 y --no-enter
```

Folder trust menu: Enter on the focused `No, exit` ends the session, so move first:

```text
❯ No, exit
  Yes, I trust this folder
```

```bash
imessenger key worker-1 Down Enter
```

`key` takes special keys only: `key worker-1 1` is a usage error (exit 1). If `key` exits 7, read the screen again before retrying.

## Scenario 5: Cancel and Redirect

When a worker is doing something wrong:

```bash
# Interrupt current task, then give new task
imessenger cancel worker-1
imessenger send worker-1 "Focus on the login component instead"
```

## Scenario 6: Messaging a Session a Person Uses

`send` submits your message together with any draft in the input box. Keep the message short by putting the content in a file:

```bash
imessenger send owner-session "Report: /path/to/report.md"
```

## Quick Reference

| Command | Description |
|---------|-------------|
| `imessenger send X "msg"` | Type the text and Enter, then confirm delivery; does not wait for a reply |
| `imessenger send X 1 --no-enter` | Type one key the dialog shows, with no Enter and no checks |
| `imessenger key X Down Enter` | Move in a menu, then confirm |
| `imessenger key X Escape` | Close a dialog |
| `imessenger cancel X` | Interrupt current task (Escape) |
| `imessenger pending X --full` | Read the open dialog (read-only) |
| `imessenger pending` | List open dialogs in all sessions (read-only) |
