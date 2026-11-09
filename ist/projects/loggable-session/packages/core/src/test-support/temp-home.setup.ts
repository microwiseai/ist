/**
 * vitest setupFiles: every test file runs with a TEMPORARY HOME (win-dev rule: tests never read
 * or write the real ~/.ist or anything under the real HOME).
 *
 * Before any test module loads, HOME / USERPROFILE / XDG_CONFIG_HOME point at a fresh mkdtemp
 * dir under os.tmpdir() (short path). os.homedir() honors HOME, so FileSystemRegistry's default
 * (~/.ist), config.json (getProcessorType), logsession-hooks profiles, session-surface's
 * ~/.config and setupChookEnvironment's ~/.chook all resolve inside it. Removed after the file
 * (rmOwnTempDir guard) and the previous values restored.
 */
import { afterAll } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { rmOwnTempDir } from './test-cleanup'

export const TEMP_HOME_PREFIX = 'ist-home-'

const saved = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
}
const home = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_HOME_PREFIX))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.XDG_CONFIG_HOME = path.join(home, '.config')

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  rmOwnTempDir(home, TEMP_HOME_PREFIX)
})
