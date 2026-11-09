/** Guard: tests run with a temporary HOME (setup file), never the real one. */
import { describe, it, expect } from 'vitest'
import * as os from 'os'
import * as path from 'path'
import { FileSystemRegistry } from './registry/FileSystemRegistry'
import { TEMP_HOME_PREFIX } from './test-support/temp-home.setup'
import { getAppDir } from './utils'

describe('temporary HOME for tests', () => {
  it('os.homedir() and HOME point at a fresh mkdtemp dir under os.tmpdir()', () => {
    for (const h of [os.homedir(), process.env.HOME!]) {
      expect(path.dirname(h)).toBe(path.resolve(os.tmpdir()))
      expect(path.basename(h).startsWith(TEMP_HOME_PREFIX)).toBe(true)
    }
  })

  it('the default registry (~/.ist) resolves inside the temporary HOME', () => {
    expect(new FileSystemRegistry().getAppDir()).toBe(path.join(os.homedir(), '.ist'))
    expect(new FileSystemRegistry().getAppDir().startsWith(path.join(os.tmpdir(), TEMP_HOME_PREFIX))).toBe(true)
  })

  it('utils default registry (config.json for getProcessorType, built at import) is inside it too', () => {
    expect(getAppDir()).toBe(path.join(os.homedir(), '.ist'))
  })
})
