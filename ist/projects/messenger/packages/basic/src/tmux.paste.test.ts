import { describe, it, expect, beforeEach, afterAll } from 'vitest'

// Executor seam (0.5.0): tmux runs through the backend's runArgv, recorded here; no real tmux.
// Assertions compare against the argv a real bash makes of the ≤0.4.1 exec string.
import { sendKeys, sendText, _setExecutorForTests } from './tmux.js'
import { fakeExecutor, legacyArgv } from './legacyArgv.testutil.js'

const ex = fakeExecutor()
_setExecutorForTests(ex)
afterAll(() => _setExecutorForTests(undefined))

const cmds = () => ex.argvs()

describe('paste-buffer uses bracketed paste (-p)', () => {
  beforeEach(() => ex.reset())

  it('sendKeys: paste-buffer -p, then Enter', async () => {
    await sendKeys('worker', 'line1\nline2', { postPasteDelay: 0 })
    const paste = cmds().filter((a) => a[0] === 'paste-buffer')
    expect(paste).toHaveLength(1)
    const buf = paste[0][3]
    expect(buf).toMatch(/^ist-\d+-\d+-\d+$/)
    expect(paste[0]).toEqual(legacyArgv(`tmux paste-buffer -p -b "${buf}" -d -t =worker:`))
    expect(cmds().at(-1)).toEqual(legacyArgv('tmux send-keys -t =worker: Enter'))
  })

  it('sendText: paste-buffer -p, no Enter', async () => {
    await sendText('worker', 'a\nb')
    const paste = cmds().filter((a) => a[0] === 'paste-buffer')
    expect(paste).toHaveLength(1)
    const buf = paste[0][3]
    expect(buf).toMatch(/^ist-\d+-\d+-\d+$/)
    expect(paste[0]).toEqual(legacyArgv(`tmux paste-buffer -p -b "${buf}" -d -t =worker:`))
    expect(cmds().some((a) => a.includes('Enter'))).toBe(false)
  })
})
