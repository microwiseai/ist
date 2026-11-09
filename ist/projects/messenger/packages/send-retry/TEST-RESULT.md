# TEST-RESULT: fix/named-buffer

## Fix Summary

**Problem**: `tmux load-buffer` writes to a global paste buffer. When multiple processes call `load-buffer` → `paste-buffer` concurrently, they can overwrite each other's buffer, causing messages to be lost or delivered to the wrong session.

**Fix**: Use named buffers via `load-buffer -b <name>` and `paste-buffer -b <name> -d` with a unique name per call (`ist-{pid}-{timestamp}-{seq}`), isolating each send operation.

**Changed file**: `src/tmux.ts` (pasteText function only, +15/-3 lines)

## Sequential Test (10 sends)

- Installed fixed tgz into `@ist/messenger-cli`
- Ran `imessenger send test-fix1 'test message fix1 - attempt N'` x10

| Attempt | Exit Code | Output | Status |
|---------|-----------|--------|--------|
| 1-10 | 0 | Sent to test-fix1 (verified) | PASS |

**Result: 10/10 (100%) success, all verified**

## Concurrent Stress Test (5 processes x 10 messages = 50 total)

Test script: `tests/concurrent-stress.ts`

- 5 tmux sessions (cat), 5 worker processes spawned simultaneously
- Each worker sends 10 messages with unique IDs to its target session
- After all workers finish, captures pane content and counts delivered messages

### Master (global buffer) - 3 runs

| Run | Delivered | Lost | Loss Rate |
|-----|-----------|------|-----------|
| 1 | 26/50 | 24 | **48.0%** |
| 2 | 29/50 | 21 | **42.0%** |
| 3 | 20/50 | 30 | **60.0%** |

**Average loss rate: ~50%**

### fix/named-buffer - 1 run

| Run | Delivered | Lost | Loss Rate |
|-----|-----------|------|-----------|
| 1 | 50/50 | 0 | **0.0%** |

**Loss rate: 0%**

## Unit & E2E Tests

```
Tests: 37 passed (37)
  - tests/send-retry.test.ts: 20 passed
  - tests/e2e.test.ts: 17 passed
```

## Conclusion

The global tmux buffer race condition is **confirmed and severe**. Under concurrent load, master loses ~50% of messages. The named-buffer fix eliminates the issue completely (0% loss). The fix is minimal, backward-compatible, and all existing tests pass.
