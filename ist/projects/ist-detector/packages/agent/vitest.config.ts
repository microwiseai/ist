import { defineConfig } from 'vitest/config'
export default defineConfig({
  test: { globals: true, environment: 'node', globalSetup: ['./vitest.global-setup.ts'], server: { deps: { inline: [/@ist\/terminal-backend/, /@ist\/conpty-supervisor/] } } },
})
