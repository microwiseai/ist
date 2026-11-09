import { describe, it, expect } from 'vitest'
import { AgyAdapter } from './AgyAdapter'
import type { CliProfile } from '@ist/adapters-core'

describe('AgyAdapter', () => {
  // Legacy launch expectations: launch defaults (--settings) off, non-win32.
  const adapter = new AgyAdapter({ sessionSettings: null, platform: 'linux' })

  it('has correct identity', () => {
    expect(adapter.type).toBe('agy')
    expect(adapter.displayName).toBe('Antigravity')
    expect(adapter.command).toBe('agy')
  })

  it('exposes --conversation as the session id arg', () => {
    expect(adapter.getSessionIdArg()).toBe('--conversation')
  })

  describe('supportsFeature', () => {
    it('supports model-selection, mcp, session-id, permissions', () => {
      expect(adapter.supportsFeature('model-selection')).toBe(true)
      expect(adapter.supportsFeature('mcp')).toBe(true)
      expect(adapter.supportsFeature('session-id')).toBe(true)
      expect(adapter.supportsFeature('permissions')).toBe(true)
    })

    it('does NOT support system-prompt', () => {
      expect(adapter.supportsFeature('system-prompt')).toBe(false)
    })
  })

  describe('buildCommand', () => {
    it('builds base command with no options', () => {
      expect(adapter.buildCommand({})).toBe('agy')
    })

    it('adds --conversation with sessionId', () => {
      expect(adapter.buildCommand({ sessionId: 'abc-123' })).toBe('agy --conversation abc-123')
    })

    it('adds --model from profile.model', () => {
      const profile = { name: 'p', model: 'gemini-2.5-pro' } as CliProfile & { model?: string }
      expect(adapter.buildCommand({ profile })).toBe('agy --model gemini-2.5-pro')
    })

    it('does NOT put systemPrompt on the command line', () => {
      const profile: CliProfile = { name: 'p', systemPrompt: 'be nice' }
      expect(adapter.buildCommand({ profile })).toBe('agy')
    })

    it('appends extraArgs', () => {
      expect(adapter.buildCommand({ extraArgs: ['--sandbox'] })).toBe('agy --sandbox')
    })

    it('combines sessionId, model and extraArgs in order', () => {
      const profile = { name: 'p', model: 'gemini-2.5-pro' } as CliProfile & { model?: string }
      expect(
        adapter.buildCommand({ sessionId: 'abc-123', profile, extraArgs: ['--sandbox'] })
      ).toBe('agy --conversation abc-123 --model gemini-2.5-pro --sandbox')
    })
  })

  describe('buildArgs', () => {
    it('returns argv array mirroring buildCommand', () => {
      const profile = { name: 'p', model: 'gemini-2.5-pro' } as CliProfile & { model?: string }
      expect(
        adapter.buildArgs({ sessionId: 'abc-123', profile, extraArgs: ['--sandbox'] })
      ).toEqual(['agy', '--conversation', 'abc-123', '--model', 'gemini-2.5-pro', '--sandbox'])
    })
  })

  // ============================================================================
  // Status pattern detection — locked against REAL agy 1.2.4 TUI frames
  // captured via tmux capture-pane on 2026-09-17.
  // ============================================================================
  describe('status patterns (real agy 1.2.4 capture)', () => {
    const p = (adapter as unknown as { statusPatternProvider: any }).statusPatternProvider

    // Verbatim (trimmed) captured frames:
    const BUSY_FRAME = [
      '> Run the shell command: echo INTEGRATION_TEST_MARKER',
      '⣾  Generating...',
      'esc to cancel                                    Gemini 3.8 Flash · high'
    ].join('\n')

    const PERMISSION_FRAME = [
      '● Bash(echo INTEGRATION_TEST_MARKER) (ctrl+o to expand)',
      'Command',
      'Requesting permission for:',
      '   echo INTEGRATION_TEST_MARKER',
      'Run this command?',
      '> 1. Yes, run command',
      "  2. Yes, and always allow in this conversation for commands that start with 'echo'",
      '  4. No, cancel',
      '  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command',
      'esc to cancel                                    Gemini 3.8 Flash · high'
    ].join('\n')

    const TRUST_FRAME = [
      'Accessing workspace:',
      'Do you trust the contents of this project?',
      '> Yes, I trust this folder',
      '  No, exit'
    ].join('\n')

    const TOOL_RUNNING_FRAME = [
      '● Bash(echo INTEGRATION_TEST_MARKER) (ctrl+o to expand)',
      '⣯  Generating...',
      'esc to cancel'
    ].join('\n')

    const IDLE_FRAME = [
      '● Bash(echo INTEGRATION_TEST_MARKER) (ctrl+o to expand)',
      '    INTEGRATION_TEST_MARKER',
      '  The command completed successfully with exit code 0.',
      '>',
      '? for shortcuts                                  Gemini 3.8 Flash · high'
    ].join('\n')

    it('detects busy/thinking on "Generating..." + "esc to cancel"', () => {
      expect(p.isThinking(BUSY_FRAME)).toBe(true)
    })

    it('detects the real command-approval permission prompt', () => {
      expect(p.hasPermissionPrompt(PERMISSION_FRAME)).toBe(true)
    })

    it('does NOT report thinking while the permission prompt is on screen', () => {
      // "esc to cancel" is present in the permission frame status line, but
      // permission must win over busy.
      expect(p.isThinking(PERMISSION_FRAME)).toBe(false)
    })

    it('detects the trust-directory prompt as a permission prompt', () => {
      expect(p.hasPermissionPrompt(TRUST_FRAME)).toBe(true)
    })

    it('detects tool running (tool marker + busy indicator)', () => {
      expect(p.isToolRunning(TOOL_RUNNING_FRAME)).toBe(true)
    })

    it('reports idle frame as neither thinking nor permission', () => {
      expect(p.isThinking(IDLE_FRAME)).toBe(false)
      expect(p.hasPermissionPrompt(IDLE_FRAME)).toBe(false)
    })

    it('locates the permission line in the permission frame', () => {
      expect(p.getLastPermissionLine(PERMISSION_FRAME)).toBeGreaterThanOrEqual(0)
    })

    it('locates an active indicator line in the busy frame', () => {
      expect(p.getLastActiveIndicatorLine(BUSY_FRAME)).toBeGreaterThanOrEqual(0)
    })

    // ---- Auto-approval API (getApprovalKeys / extractPermissionRequest / canFire) ----
    it('extractPermissionRequest pulls the command as an exec target', () => {
      expect(p.extractPermissionRequest(PERMISSION_FRAME)).toEqual({
        kind: 'exec',
        target: 'echo INTEGRATION_TEST_MARKER'
      })
    })

    it('extractPermissionRequest returns null when no prompt present', () => {
      expect(p.extractPermissionRequest(IDLE_FRAME)).toBeNull()
      expect(p.extractPermissionRequest(BUSY_FRAME)).toBeNull()
    })

    it('canFire is true only on a fully-rendered approval menu', () => {
      expect(p.canFire(PERMISSION_FRAME)).toBe(true)
    })

    it('canFire is false on partial/absent menus (no-fire safety)', () => {
      // "Run this command?" alone, before the numbered options paint.
      const partial = 'Requesting permission for:\n   echo hi\nRun this command?'
      expect(p.canFire(partial)).toBe(false)
      expect(p.canFire(BUSY_FRAME)).toBe(false)
      expect(p.canFire(IDLE_FRAME)).toBe(false)
    })

    it('getApprovalKeys parses the real numbered menu (number + Enter)', () => {
      const keys = adapter.getApprovalKeys(PERMISSION_FRAME)
      expect(keys.yes).toEqual({ keys: '1', sendEnter: true })
      expect(keys.no).toEqual({ keys: '4', sendEnter: true })
      // "always allow in this conversation" → session-scope remember (option 2)
      expect(keys.yesRemember).toEqual({ keys: '2', sendEnter: true })
    })

    it('getApprovalKeys falls back to measured 1/4 with no content', () => {
      const keys = adapter.getApprovalKeys()
      expect(keys.yes).toEqual({ keys: '1', sendEnter: true })
      expect(keys.no).toEqual({ keys: '4', sendEnter: true })
    })
  })

  describe('launch defaults (inherited from @ist/cli-host-agy 0.1.1)', () => {
    it('default adapter passes session --settings altScreenMode never (no clearScrollbackOnResize)', () => {
      expect(new AgyAdapter().buildArgs({ sessionId: 's' })).toEqual([
        process.platform === 'win32' ? expect.any(String) : 'agy',
        '--settings', '{"altScreenMode":"never"}', '--conversation', 's'
      ])
    })
  })

  describe('getStartupPromptHandlers (trust prompt)', () => {
    const [h] = new AgyAdapter().getStartupPromptHandlers()
    const TRUST = [
      'Accessing workspace:',
      'Do you trust the contents of this project?',
      '> Yes, I trust this folder',
      '  No, exit'
    ].join('\n')

    it('responds with Enter only (un-numbered menu, default = Yes)', () => {
      expect(h.response).toBe('')
    })

    it('matches only once the menu option is painted', () => {
      expect(h.pattern.test(TRUST)).toBe(true)
      expect(h.pattern.test('Do you trust the contents of this project?')).toBe(false)
      expect(h.pattern.test('> Yes, I trust this folder')).toBe(false)
    })

    it('does not match the command-approval menu', () => {
      expect(h.pattern.test('Run this command?\n> 1. Yes, run command\n  4. No, cancel')).toBe(false)
    })
  })
})
