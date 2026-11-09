// Global test guard: no test may write to the real ~/.ist/logs/messenger-events.
// Logging is OFF and the directory points at a temp dir; tests that check the
// log re-enable it with their own temp IST_MESSENGER_EVENTLOG_DIR.
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

process.env.IST_MESSENGER_EVENTLOG = '0'
process.env.IST_MESSENGER_EVENTLOG_DIR = mkdtempSync(join(tmpdir(), 'ist-msg-cli-evlog-test-'))
// Never create input locks under the real ~/.ist/messenger/locks either
process.env.IST_MESSENGER_LOCK_DIR = mkdtempSync(join(tmpdir(), 'ist-msg-cli-lock-test-'))
