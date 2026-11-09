/**
 * Interface / pickBackend / ConPtyBackend-stub contract tests.
 */

import { describe, it, expect } from 'vitest'
import { pickBackend } from './pickBackend.js'
import { TmuxBackend } from './tmux/TmuxBackend.js'
import { ConPtyBackend } from './conpty/ConPtyBackend.js'
import { TerminalFeatureUnsupportedError } from './interface.js'

describe('pickBackend — pure OS switch (no fallback)', () => {
  it('returns TmuxBackend on non-win32', () => {
    const b = pickBackend({ platform: 'linux' })
    expect(b).toBeInstanceOf(TmuxBackend)
    expect(b.type).toBe('tmux')
  })

  it('returns ConPtyBackend on win32', () => {
    const b = pickBackend({ platform: 'win32' })
    expect(b).toBeInstanceOf(ConPtyBackend)
    expect(b.type).toBe('conpty')
  })

  it('forwards tmux options', async () => {
    // prefix '' → no ist-- prefix; recorder captures the emitted command
    const commands: string[][] = []
    const b = pickBackend({
      platform: 'linux',
      tmux: { prefix: '', quoteTarget: false, hasSessionRedirect: false, exec: {
        async runArgv(f, a) { commands.push([f, ...a]); return { stdout: '', stderr: '' } },
      } },
    })
    await b.hasSession({ session: 'foo' })
    expect(commands[0]).toEqual(['tmux', 'has-session', '-t', '=foo'])
  })

  it('defaults to the real process.platform when unspecified', () => {
    const b = pickBackend()
    // On this Linux dev/CI host it must be tmux; asserts the default path resolves.
    expect(b.type).toBe(process.platform === 'win32' ? 'conpty' : 'tmux')
  })
})

describe('ConPtyBackend (M2) capability declaration', () => {
  const b = new ConPtyBackend()

  it('isAvailable() is false on non-win32 (pure OS guard — never selected off-Windows)', async () => {
    // On Linux the backend guards platform even though its methods can run in direct mode.
    if (process.platform !== 'win32') {
      expect(await b.isAvailable()).toBe(false)
    }
  })

  it('declares static capabilities: attach-external / set-option / paste-buffer / panes / set-environment = false', () => {
    expect(b.supportsFeature('attach-external')).toBe(false)
    expect(b.supportsFeature('set-option')).toBe(false)
    expect(b.supportsFeature('paste-buffer')).toBe(false)
    expect(b.supportsFeature('panes')).toBe(false)
    // live set-environment injection is impossible on ConPTY (create-time only, R6)
    expect(b.supportsFeature('set-environment')).toBe(false)
  })

  it('declares supported surfaces: create / send-keys / capture / list / kill / stream / scrollback / rename / attach-interactive = true', () => {
    for (const f of [
      'create', 'send-keys', 'capture', 'list', 'kill', 'stream', 'scrollback', 'rename', 'attach-interactive',
    ] as const) {
      expect(b.supportsFeature(f)).toBe(true)
    }
  })

  it('statically-unsupported methods throw TerminalFeatureUnsupportedError (transparent gap, no no-op)', async () => {
    await expect(b.setEnvironment({ session: 'x' }, {})).rejects.toBeInstanceOf(TerminalFeatureUnsupportedError)
    await expect(b.setOption!({ session: 'x' }, 'mouse', 'on')).rejects.toBeInstanceOf(TerminalFeatureUnsupportedError)
  })
})
