/**
 * IST_SUPERVISOR_PIPE as the client default (win-dev winbox finding): a client without pipePath must
 * dial the pipe the daemons were told to use, not the hard-coded default. Explicit option wins;
 * blank env is ignored. Both the v1 ConPtyCore and the 0.4 ConPtyBackend. Fake supervisor module
 * (records the PipeClient path), no daemon.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { fileURLToPath } from 'url'
import { resolveSupervisorPipe } from './supervisorEnv.js'
import { ConPtyCore } from './v1/conpty/ConPtyCore.js'
import { ConPtyBackend } from './conpty/ConPtyBackend.js'
import { instances } from './v1/conpty/fakeSupervisorModule.testutil.js'

const FAKE_MOD = fileURLToPath(new URL('./v1/conpty/fakeSupervisorModule.testutil.ts', import.meta.url))
const saved = process.env.IST_SUPERVISOR_PIPE
afterEach(() => {
  if (saved === undefined) delete process.env.IST_SUPERVISOR_PIPE
  else process.env.IST_SUPERVISOR_PIPE = saved
  instances.length = 0
})
const lastPath = () => instances[instances.length - 1]?.path

describe('resolveSupervisorPipe', () => {
  it('explicit > env (non-blank) > undefined (supervisor default)', () => {
    expect(resolveSupervisorPipe('\\\\.\\pipe\\x', { IST_SUPERVISOR_PIPE: '\\\\.\\pipe\\env' })).toBe('\\\\.\\pipe\\x')
    expect(resolveSupervisorPipe(undefined, { IST_SUPERVISOR_PIPE: '\\\\.\\pipe\\env' })).toBe('\\\\.\\pipe\\env')
    expect(resolveSupervisorPipe(undefined, { IST_SUPERVISOR_PIPE: '  ' })).toBeUndefined()
    expect(resolveSupervisorPipe(undefined, {})).toBeUndefined()
  })
})

describe('client default pipe follows IST_SUPERVISOR_PIPE', () => {
  it('ConPtyCore (v1): env pipe when no pipePath; explicit pipePath wins; unset → supervisor default', async () => {
    process.env.IST_SUPERVISOR_PIPE = 'env-pipe'
    await new ConPtyCore({ supervisorModule: FAKE_MOD, autoStartDaemon: false }).connect()
    expect(lastPath()).toBe('env-pipe')
    await new ConPtyCore({ supervisorModule: FAKE_MOD, autoStartDaemon: false, pipePath: 'opt-pipe' }).connect()
    expect(lastPath()).toBe('opt-pipe')
    delete process.env.IST_SUPERVISOR_PIPE
    await new ConPtyCore({ supervisorModule: FAKE_MOD, autoStartDaemon: false }).connect()
    expect(lastPath()).toBe('default') // PipeClient got no path → its own default
  })

  it('ConPtyBackend (0.4 API, pickBackend path): same rule', async () => {
    process.env.IST_SUPERVISOR_PIPE = 'env-pipe'
    await new ConPtyBackend({ supervisorModule: FAKE_MOD, autoStartDaemon: false }).hasSession({ session: 'x' })
    expect(lastPath()).toBe('env-pipe')
    await new ConPtyBackend({ supervisorModule: FAKE_MOD, autoStartDaemon: false, pipePath: 'opt-pipe' }).hasSession({ session: 'x' })
    expect(lastPath()).toBe('opt-pipe')
  })
})
