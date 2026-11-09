import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // Isolation: no test may prune or write the real ~/.ist/smon. Tests that
    // verify retention/audit enable them explicitly (injected dirs/sinks).
    env: {
      SMON_LOG_RETENTION_DAYS: '0',
      SMON_AUDIT_DISABLED: '1',
    },
    include: ['src/**/*.test.ts'],
    // Fake HOME + pruning sentinels (fails the run if a test pruned ~/.ist/smon).
    globalSetup: ['src/__tests__/setup/homeSentinel.ts'],
    coverage: {
      reporter: ['text', 'json', 'html'],
    },
  },
})
