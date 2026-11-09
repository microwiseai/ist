// Global test guard: no test may write to the real ~/.ist/logs/messenger-events.
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

process.env.IST_MESSENGER_EVENTLOG = '0';
process.env.IST_MESSENGER_EVENTLOG_DIR = mkdtempSync(join(tmpdir(), 'sesh-session-evlog-test-'));
