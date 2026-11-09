import { defineConfig } from 'vitest/config'
export default defineConfig({
  test: {
    server: { deps: { inline: ['@ist/terminal-backend'] } },
    // Every test file runs with a temporary HOME (never the real ~/.ist) — see the setup file.
    setupFiles: ['./src/test-support/temp-home.setup.ts'],
  },
})
