// M11: the default inbox dir comes from os.homedir(), never from $HOME. Windows desktop has no
// HOME; `process.env.HOME || ''` put the inbox under the current folder.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { join, isAbsolute } from 'path'

const FAKE_HOME = join('/', 'fake-userprofile')

describe('DEFAULT_INBOX_DIR', () => {
  let savedHome: string | undefined
  beforeEach(() => {
    savedHome = process.env.HOME
    vi.resetModules()
  })
  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    vi.doUnmock('os')
  })

  it('no HOME (Windows desktop): under os.homedir(), not the current folder', async () => {
    delete process.env.HOME
    vi.doMock('os', async (orig) => ({ ...(await orig<typeof import('os')>()), homedir: () => FAKE_HOME }))
    const { DEFAULT_INBOX_DIR } = await import('../src/manager')
    expect(DEFAULT_INBOX_DIR).toBe(join(FAKE_HOME, '.ist', 'messenger', 'inbox'))
    expect(isAbsolute(DEFAULT_INBOX_DIR)).toBe(true)
  })

  it('POSIX: same path as before ($HOME = os.homedir())', async () => {
    const { homedir } = await import('os')
    const { DEFAULT_INBOX_DIR } = await import('../src/manager')
    expect(DEFAULT_INBOX_DIR).toBe(join(homedir(), '.ist', 'messenger', 'inbox'))
    if (savedHome) expect(DEFAULT_INBOX_DIR).toBe(join(savedHome, '.ist', 'messenger', 'inbox'))
  })
})
