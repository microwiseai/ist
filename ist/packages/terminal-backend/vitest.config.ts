import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Each worker gets an isolated tmux server (never the real one) — see the setup file.
    setupFiles: ['src/test-setup/isolate-tmux.testutil.ts'],
    // Real tmux/pty lifecycle tests make many sequential process calls; on a loaded host
    // (load avg 40-70 observed) they exceed vitest's 5s default without any assertion failing.
    testTimeout: 30000,
    coverage: {
      reporter: ['text', 'json', 'html'],
    },
  },
})
