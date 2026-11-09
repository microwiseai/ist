/**
 * Behaviour equivalence: launch/display cases moved from
 * @ist/adapters-agy 0.1.1 src/AgyAdapter.test.ts — expected values are
 * byte-identical to the original.
 */
import { describe, it, expect } from 'vitest'
import { AgyCliHost } from '../AgyCliHost'
import type { CliProfile } from '@ist/cli-host-core'

describe('AgyCliHost', () => {
  // Legacy (0.1.0) behaviour: launch defaults off, non-win32.
  const host = new AgyCliHost({ sessionSettings: null, platform: 'linux' })

  it('has correct identity', () => {
    expect(host.type).toBe('agy')
    expect(host.displayName).toBe('Antigravity')
    expect(host.command).toBe('agy')
  })

  it('exposes --conversation as the session id arg', () => {
    expect(host.getSessionIdArg()).toBe('--conversation')
  })

  it('has the displayConfig (△ / blue / Antigravity)', () => {
    expect(host.getDisplayConfig()).toEqual({
      icon: '△',
      statusBarColor: 'blue',
      statusBarLabel: 'Antigravity'
    })
  })

  describe('supportsFeature', () => {
    it('supports model-selection, mcp, session-id, permissions', () => {
      expect(host.supportsFeature('model-selection')).toBe(true)
      expect(host.supportsFeature('mcp')).toBe(true)
      expect(host.supportsFeature('session-id')).toBe(true)
      expect(host.supportsFeature('permissions')).toBe(true)
    })

    it('does NOT support system-prompt', () => {
      expect(host.supportsFeature('system-prompt')).toBe(false)
    })
  })

  describe('buildCommand', () => {
    it('builds base command with no options', () => {
      expect(host.buildCommand({})).toBe('agy')
    })

    it('adds --conversation with sessionId', () => {
      expect(host.buildCommand({ sessionId: 'abc-123' })).toBe('agy --conversation abc-123')
    })

    it('adds --model from profile.model', () => {
      const profile = { name: 'p', model: 'gemini-2.5-pro' } as CliProfile & { model?: string }
      expect(host.buildCommand({ profile })).toBe('agy --model gemini-2.5-pro')
    })

    it('does NOT put systemPrompt on the command line', () => {
      const profile: CliProfile = { name: 'p', systemPrompt: 'be nice' }
      expect(host.buildCommand({ profile })).toBe('agy')
    })

    it('appends extraArgs', () => {
      expect(host.buildCommand({ extraArgs: ['--sandbox'] })).toBe('agy --sandbox')
    })

    it('combines sessionId, model and extraArgs in order', () => {
      const profile = { name: 'p', model: 'gemini-2.5-pro' } as CliProfile & { model?: string }
      expect(
        host.buildCommand({ sessionId: 'abc-123', profile, extraArgs: ['--sandbox'] })
      ).toBe('agy --conversation abc-123 --model gemini-2.5-pro --sandbox')
    })
  })

  describe('buildArgs', () => {
    it('returns argv array mirroring buildCommand', () => {
      const profile = { name: 'p', model: 'gemini-2.5-pro' } as CliProfile & { model?: string }
      expect(
        host.buildArgs({ sessionId: 'abc-123', profile, extraArgs: ['--sandbox'] })
      ).toEqual(['agy', '--conversation', 'abc-123', '--model', 'gemini-2.5-pro', '--sandbox'])
    })
  })

  describe('session id / install hint', () => {
    it('generateSessionId returns a UUID', async () => {
      expect(await host.generateSessionId()).toMatch(/^[0-9a-f-]{36}$/)
    })

    it('getInstallHint is undefined (not overridden)', () => {
      expect(host.getInstallHint()).toBeUndefined()
    })
  })
})
