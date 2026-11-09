import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // Never write test events into the real ~/.ist/logs/messenger-events (see vitest.setup.ts).
    env: { IST_MESSENGER_EVENTLOG: '0' },
    setupFiles: ['./vitest.setup.ts'],
  },
})
