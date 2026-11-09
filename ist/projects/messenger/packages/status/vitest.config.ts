import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Never write test logs into the real ~/.ist (vitest.setup.ts: logging off, temp HOME).
    env: { IST_MESSENGER_EVENTLOG: '0' },
    setupFiles: ['./vitest.setup.ts'],
  },
})
