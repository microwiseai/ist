/**
 * ClaudeAdapter Tests
 */

import { describe, it, expect } from 'vitest'
import { ClaudeAdapter } from './ClaudeAdapter'

describe('ClaudeAdapter', () => {
  const adapter = new ClaudeAdapter()

  describe('basic properties', () => {
    it('should have correct type', () => {
      expect(adapter.type).toBe('claude')
    })

    it('should have correct display name', () => {
      expect(adapter.displayName).toBe('Claude Code')
    })

    it('should have correct command', () => {
      expect(adapter.command).toBe('claude')
    })

    it('should have empty default args', () => {
      expect(adapter.defaultArgs).toEqual([])
    })
  })

  describe('buildCommand', () => {
    it('should build basic command', () => {
      const command = adapter.buildCommand({})
      expect(command).toBe('claude')
    })

    it('should include session-id when provided', () => {
      const command = adapter.buildCommand({ sessionId: 'test-123' })
      expect(command).toBe('claude --session-id test-123')
    })

    it('should include system prompt from profile', () => {
      const command = adapter.buildCommand({
        profile: { name: 'test', systemPrompt: 'You are helpful.' }
      })
      expect(command).toBe("claude --system-prompt 'You are helpful.'")
    })

    it('should include both session-id and system prompt', () => {
      const command = adapter.buildCommand({
        sessionId: 'abc-123',
        profile: { name: 'test', systemPrompt: 'Be concise.' }
      })
      expect(command).toBe("claude --session-id abc-123 --system-prompt 'Be concise.'")
    })

    it('should replace {{SESSION_NAME}} placeholder', () => {
      const command = adapter.buildCommand({
        sessionName: 'my-session',
        profile: { name: 'test', systemPrompt: 'Session: {{SESSION_NAME}}' }
      })
      expect(command).toContain('Session: my-session')
    })

    it('should escape single quotes in system prompt', () => {
      const command = adapter.buildCommand({
        profile: { name: 'test', systemPrompt: "Don't say hello" }
      })
      expect(command).toContain("'Don'\\''t say hello'")
    })
  })

  describe('getSessionIdArg', () => {
    it('should return --session-id', () => {
      expect(adapter.getSessionIdArg()).toBe('--session-id')
    })
  })

  describe('supportsFeature', () => {
    it('should support session-id', () => {
      expect(adapter.supportsFeature('session-id')).toBe(true)
    })

    it('should support system-prompt', () => {
      expect(adapter.supportsFeature('system-prompt')).toBe(true)
    })

    it('should support model-selection', () => {
      expect(adapter.supportsFeature('model-selection')).toBe(true)
    })

    it('should support hooks', () => {
      expect(adapter.supportsFeature('hooks')).toBe(true)
    })

    it('should not support unknown feature', () => {
      expect(adapter.supportsFeature('unknown-feature' as any)).toBe(false)
    })
  })

  describe('getDisplayConfig', () => {
    it('should return correct display config', () => {
      const config = adapter.getDisplayConfig()

      expect(config.icon).toBe('✽')
      expect(config.statusBarColor).toBe('blue')
      expect(config.statusBarLabel).toBe('Claude Code')
    })

    it('should return a copy (not the original)', () => {
      const config1 = adapter.getDisplayConfig()
      const config2 = adapter.getDisplayConfig()

      expect(config1).not.toBe(config2)
      expect(config1).toEqual(config2)
    })
  })

  describe('getStatusPatternProvider', () => {
    it('should return a pattern provider', () => {
      const provider = adapter.getStatusPatternProvider()

      expect(provider).toBeDefined()
      expect(provider.cliType).toBe('claude')
    })

    it('should return functional pattern provider', () => {
      const provider = adapter.getStatusPatternProvider()

      // Test thinking detection
      expect(provider.isThinking('✽ Working on it…')).toBe(true)
      expect(provider.isThinking('idle')).toBe(false)
    })
  })
})
