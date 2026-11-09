// Keep tests from writing the structured event log into the real ~/.ist/logs:
// one temp dir for the whole run (inherited by workers via env), removed on teardown.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export default function setup(): (() => void) | void {
  if (process.env.IST_DETECTOR_EVENTS_DIR) return
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'detector-events-test-'))
  process.env.IST_DETECTOR_EVENTS_DIR = tmp
  return () => {
    fs.rmSync(tmp, { recursive: true, force: true })
    delete process.env.IST_DETECTOR_EVENTS_DIR
  }
}
