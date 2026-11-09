/**
 * Behaviour equivalence: launch/display cases moved from
 * @ist/adapters-copilot 0.1.2 src/CopilotAdapter.test.ts — expected values are
 * byte-identical to the original.
 */
import { describe, it, expect } from 'vitest'
import { CopilotCliHost } from '../CopilotCliHost'

const host = new CopilotCliHost()

describe('CopilotCliHost identity & display', () => {
  it('exposes type / displayName / command', () => {
    expect(host.type).toBe('copilot')
    expect(host.displayName).toBe('GitHub Copilot')
    expect(host.command).toBe('copilot')
  })

  it('has the agreed displayConfig (❖ / cyan / Copilot)', () => {
    expect(host.getDisplayConfig()).toEqual({
      icon: '❖',
      statusBarColor: 'cyan',
      statusBarLabel: 'Copilot'
    })
  })

  it('getDisplayConfig returns a copy', () => {
    const a = host.getDisplayConfig()
    a.icon = 'X'
    expect(host.getDisplayConfig().icon).toBe('❖')
  })
})

describe('CopilotCliHost features', () => {
  it('supports session-id, model-selection, mcp, hooks, permissions', () => {
    for (const f of ['session-id', 'model-selection', 'mcp', 'hooks', 'permissions'] as const) {
      expect(host.supportsFeature(f)).toBe(true)
    }
  })

  it('does NOT advertise system-prompt (file-based instructions instead)', () => {
    expect(host.supportsFeature('system-prompt')).toBe(false)
  })

  it('uses --session-id as the session id arg', () => {
    expect(host.getSessionIdArg()).toBe('--session-id')
  })
})

describe('CopilotCliHost.buildCommand', () => {
  it('builds the bare command with no options', () => {
    expect(host.buildCommand({})).toBe('copilot')
  })

  it('adds --session-id <id> when a sessionId is given', () => {
    expect(host.buildCommand({ sessionId: 'abc123' })).toBe('copilot --session-id abc123')
  })

  it('adds --model <model> via forward-compat option', () => {
    const cmd = host.buildCommand({ model: 'gpt-5' } as any)
    expect(cmd).toBe('copilot --model gpt-5')
  })

  it('appends extraArgs (e.g. --allow-all-tools -p)', () => {
    const cmd = host.buildCommand({ extraArgs: ['--allow-all-tools', '-p', 'hi'] })
    expect(cmd).toBe('copilot --allow-all-tools -p hi')
  })

  it('combines session-id + model + extraArgs in order', () => {
    const cmd = host.buildCommand({
      sessionId: 'sess1',
      extraArgs: ['--yolo']
    } as any)
    expect(cmd).toBe('copilot --session-id sess1 --yolo')
  })
})

describe('CopilotCliHost inherited launch defaults (unchanged from BaseAdapter)', () => {
  it('buildArgs = command + --session-id + extraArgs (raw argv)', () => {
    expect(host.buildArgs({ sessionId: 's1', extraArgs: ['-p', 'a b'] })).toEqual([
      'copilot', '--session-id', 's1', '-p', 'a b'
    ])
    expect(host.buildArgs({})).toEqual(['copilot'])
  })

  it('generateSessionId returns a UUID', async () => {
    expect(await host.generateSessionId()).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('getInstallHint is undefined (not overridden)', () => {
    expect(host.getInstallHint()).toBeUndefined()
  })
})
