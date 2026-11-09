import { defineConfig } from 'vitest/config'
import { tmpdir } from 'os'
import { join } from 'path'

export default defineConfig({
  test: {
    // Monitors started by tests write their live state file here, never to ~/.ist/smon/live.
    env: { SMON_LIVE_DIR: join(tmpdir(), `smon-live-test-${process.pid}`) },
  },
})
