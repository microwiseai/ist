import { describe, it, expect, beforeEach, afterAll } from 'vitest'

// Executor seam (0.5.0): tmux runs through the backend's runArgv, recorded here; no real tmux.
// Assertions compare against the argv a real bash makes of the ≤0.4.1 exec string.
import { sendKey, _setExecutorForTests } from './tmux.js'
import { fakeExecutor, legacyArgv } from './legacyArgv.testutil.js'

const ex = fakeExecutor()
_setExecutorForTests(ex)
afterAll(() => _setExecutorForTests(undefined))

describe('sendKey (direct-exec, no Enter)', () => {
  beforeEach(() => ex.reset())

  it('sends the key name as a tmux send-keys arg with NO Enter', async () => {
    await sendKey('worker', 'y')
    // Exactly one tmux call, the send-keys command, and NO separate Enter.
    expect(ex.argvs()).toHaveLength(1)
    const cmd = ex.argvs()[0]
    expect(cmd).toEqual(legacyArgv('tmux send-keys -t =worker: y'))
    expect(cmd).not.toContain('Enter')
  })

  it('supports named keys (e.g. Escape) as a key, not literal text', async () => {
    await sendKey('worker-1', 'Escape')
    const cmd = ex.argvs()[0]
    expect(cmd).toEqual(legacyArgv('tmux send-keys -t =worker-1: Escape'))
  })
})
