// Global test guard: no test may write to the real ~/.ist/logs/messenger-status.
// Logging is OFF by default; eventlog tests re-enable it with a temp HOME.
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll } from 'vitest'

const home = mkdtempSync(join(tmpdir(), 'ist-msg-status-test-home-'))
process.env.IST_MESSENGER_EVENTLOG = '0'
process.env.HOME = home

afterAll(() => rmSync(home, { recursive: true, force: true }))
