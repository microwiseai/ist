/**
 * Stage 5: createTerminalBackend (OS switch + declared capabilities) and assertBackend.
 * ConPTY path uses a fake transport only (no supervisor/daemon on Linux, D7).
 */
import { describe, expect, it } from 'vitest'
import { createTerminalBackend, assertBackend } from './factory.js'
import { TmuxCore } from './tmux/TmuxCore.js'
import { ConPtyCore } from './conpty/ConPtyCore.js'
import { fakeWire, ALL_FEATURES } from './conpty/fakeWire.testutil.js'
import { CapabilityUnsupportedError, InvalidOptionError } from './errors.js'
import { TmuxBackend } from '../tmux/TmuxBackend.js'

const noExec = { runArgv: async () => ({ stdout: '', stderr: '' }) }
const reject = (p: Promise<unknown>) => p.then(() => undefined, (e) => e)

describe('createTerminalBackend', () => {
  it('linux → TmuxCore; declared capabilities checked at creation', async () => {
    const b = await createTerminalBackend({ platform: 'linux', tmux: { exec: noExec }, require: ['input.bracketedPaste', 'transcript.raw', 'identity.processTree'] })
    expect(b).toBeInstanceOf(TmuxCore)
    const e = await reject(createTerminalBackend({ platform: 'linux', tmux: { exec: noExec }, require: ['watch.raw', 'transcript.rendered', 'made.up' as never] }))
    expect(e).toBeInstanceOf(CapabilityUnsupportedError)
    expect((e as CapabilityUnsupportedError).missing).toEqual(['watch.raw', 'transcript.rendered', 'made.up'])
  })

  it('win32 → ConPtyCore, connected (hello) before the check', async () => {
    const w = fakeWire()
    const b = await createTerminalBackend({ platform: 'win32', conpty: { transport: async () => w }, require: ['input.bracketedPaste', 'input.keyNames', 'transcript.atCreate.rendered'] })
    expect(b).toBeInstanceOf(ConPtyCore)
    expect(w.calls[0]).toEqual(['hello'])
  })

  it('win32 + old daemon (protocol 0): fails at creation and closes the wire', async () => {
    const w = fakeWire({ protocol: 0, features: ALL_FEATURES })
    const e = await reject(createTerminalBackend({ platform: 'win32', conpty: { transport: async () => w }, require: ['input.bracketedPaste'] }))
    expect(e).toBeInstanceOf(CapabilityUnsupportedError)
    expect((e as CapabilityUnsupportedError).version).toMatch(/protocol 0/)
    expect(w.closed).toBe(true)
  })

  it('validates every option bag on every platform (R-CAP)', async () => {
    expect(await reject(createTerminalBackend({ platform: 'linux', conpty: { prefix: 'x' } as never }))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(createTerminalBackend({ platform: 'win32', tmux: { quoteTarget: true } as never }))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(createTerminalBackend({ requires: [] } as never))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(createTerminalBackend({ require: 'input.bracketedPaste' as never }))).toBeInstanceOf(InvalidOptionError)
  })
})

describe('assertBackend', () => {
  it('a 0.4 backend (no interfaceVersion / requireCapabilities) is rejected', () => {
    let e: unknown
    try {
      assertBackend(new TmuxBackend({ exec: noExec } as never), ['input.bracketedPaste'])
    } catch (x) {
      e = x
    }
    expect(e).toBeInstanceOf(CapabilityUnsupportedError)
    expect((e as CapabilityUnsupportedError).missing).toEqual(['interfaceVersion>=1', 'input.bracketedPaste'])
    expect(() => assertBackend(null)).toThrow(CapabilityUnsupportedError)
    expect(() => assertBackend({ interfaceVersion: 0, requireCapabilities() {} })).toThrow(CapabilityUnsupportedError)
  })

  it('a v1 backend delegates to requireCapabilities', () => {
    const b = new TmuxCore({ exec: noExec })
    expect(() => assertBackend(b, ['input.bracketedPaste'])).not.toThrow()
    expect(() => assertBackend(b, ['watch.raw'])).toThrow(CapabilityUnsupportedError)
  })
})
