import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Never write test events into the real ~/.ist/logs/messenger-events:
    // logging is OFF by default and the directory points at a temp dir (vitest.setup.ts).
    // eventLog.test.ts re-enables logging with its own temp IST_MESSENGER_EVENTLOG_DIR.
    env: { IST_MESSENGER_EVENTLOG: '0' },
    setupFiles: ['./vitest.setup.ts'],
  },
})
