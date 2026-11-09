---
description: Session start checklist - run at beginning of every session
when: At the start of any TDA session (manager or worker)
---

# Session Start Checklist

Run this at the beginning of every session.

## 1. Check Available Prompts

```bash
skit prompt list
```

Review which prompts are available for your task context.

## 2. Verify Workspace

Confirm your workspace path:
```bash
pwd
```

**IMPORTANT**: Always use absolute paths from your workspace. Never use paths like `/Users/...` or other system directories.

## 3. For Managers

Before delegating work:
- Review `when-to-qa` prompt for QA integration
- Plan worker allocation (one repo = one package; no concurrent edits of one repo; see `worker-management` → Worker Allocation)

```bash
skit prompt show when-to-qa
```

## 4. For Workers

Before starting task:
- Understand the task scope
- Check if similar work exists
- Work only in the original checkouts of your assigned repo(s), committing to main (no branches/
  worktree/clones — see `worker-management` → Worker Allocation)
- Need another package's unpublished change? Don't work around it (manual link/symlink/alias/copy) —
  report to the Manager

```bash
ls -la
git status
```

## 5. Communication Ready

Verify sessions are visible:
```bash
imessenger list
```

---

After completing this checklist, you're ready to proceed with your task.
