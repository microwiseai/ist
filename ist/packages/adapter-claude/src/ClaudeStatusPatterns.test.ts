/**
 * ClaudeStatusPatterns Tests
 */

import { describe, it, expect } from 'vitest'
import { ClaudeStatusPatterns } from './ClaudeStatusPatterns'

describe('ClaudeStatusPatterns', () => {
  const patterns = new ClaudeStatusPatterns()

  describe('cliType', () => {
    it('should be claude', () => {
      expect(patterns.cliType).toBe('claude')
    })
  })

  describe('isThinking', () => {
    it('should detect ✽ Working… pattern', () => {
      expect(patterns.isThinking('✽ Working on something…')).toBe(true)
    })

    it('should detect ✶ Working… pattern', () => {
      expect(patterns.isThinking('✶ Analyzing code…')).toBe(true)
    })

    it('should detect ∴ pattern', () => {
      expect(patterns.isThinking('∴ Processing request… (')).toBe(true)
    })

    it('should detect ... suffix', () => {
      expect(patterns.isThinking('✽ Thinking about it...')).toBe(true)
    })

    it('should not detect completed patterns', () => {
      expect(patterns.isThinking('○ Done')).toBe(false)
    })

    it('should not detect idle state', () => {
      expect(patterns.isThinking('? for shortcuts')).toBe(false)
    })
  })

  describe('isToolRunning', () => {
    it('should detect ⎿ ToolName… pattern', () => {
      expect(patterns.isToolRunning('  ⎿ Bash executing…')).toBe(true)
    })

    it('should detect tool with ... suffix', () => {
      expect(patterns.isToolRunning('  ⎿ Read file...')).toBe(true)
    })

    it('should not detect completed tool', () => {
      expect(patterns.isToolRunning('  ⎿ Done')).toBe(false)
    })
  })

  describe('isHookRunning', () => {
    it('should detect Running Hooks… pattern', () => {
      expect(patterns.isHookRunning('Running Hooks…')).toBe(true)
    })

    it('should detect Running hook... (singular, no space before hook)', () => {
      // Pattern expects \S* between Running and hook (no space)
      expect(patterns.isHookRunning('Running PreCommitHook...')).toBe(true)
    })

    it('should not detect completed hooks', () => {
      expect(patterns.isHookRunning('Hooks completed')).toBe(false)
    })
  })

  describe('isStopped', () => {
    it('should detect Interrupted', () => {
      const content = 'Some output\nInterrupted\nMore output'
      expect(patterns.isStopped(content)).toBe(true)
    })

    it('should detect Thought for N', () => {
      const content = 'Response here\nThought for 5 seconds\nEnd'
      expect(patterns.isStopped(content)).toBe(true)
    })

    it('should only check last 5 lines', () => {
      const lines = [
        'Line 1',
        'Line 2',
        'Interrupted', // This is in line 3
        'Line 4',
        'Line 5',
        'Line 6',
        'Line 7',
        'Line 8' // Last 5 lines are 4-8, so Interrupted won't be detected
      ]
      expect(patterns.isStopped(lines.join('\n'))).toBe(false)
    })

    it('should detect stopped in last 5 lines', () => {
      const lines = [
        'Line 1',
        'Line 2',
        'Line 3',
        'Line 4',
        'Interrupted', // This IS in last 5 lines
        'Line 6',
        'Line 7'
      ]
      expect(patterns.isStopped(lines.join('\n'))).toBe(true)
    })
  })

  describe('hasPermissionPrompt', () => {
    it('should detect ❯ Yes/No style prompt', () => {
      expect(patterns.hasPermissionPrompt('❯ Yes\n  No')).toBe(true)
    })

    it('should detect ❯ Do you want to prompt', () => {
      expect(patterns.hasPermissionPrompt('❯ Do you want to proceed?')).toBe(true)
    })

    it('should detect (y/n) prompt', () => {
      expect(patterns.hasPermissionPrompt('Continue? (y/n)')).toBe(true)
    })

    it('should detect (yes/no) prompt', () => {
      expect(patterns.hasPermissionPrompt('Are you sure? (yes/no)')).toBe(true)
    })

    it('should detect Enter to select prompt', () => {
      expect(patterns.hasPermissionPrompt('Press Enter to select')).toBe(true)
    })

    it('should detect allow all edits prompt', () => {
      expect(patterns.hasPermissionPrompt('❯ allow all edits')).toBe(true)
    })

    it('should not detect regular text', () => {
      expect(patterns.hasPermissionPrompt('Some regular output')).toBe(false)
    })
  })

  describe('hasQuestionPrompt', () => {
    it('should detect Would you like question', () => {
      expect(patterns.hasQuestionPrompt('Would you like me to help?')).toBe(true)
    })

    it('should detect Which question', () => {
      expect(patterns.hasQuestionPrompt('Which file should I edit?')).toBe(true)
    })

    it('should detect How would you question', () => {
      expect(patterns.hasQuestionPrompt('How would you like to proceed?')).toBe(true)
    })

    it('should not detect regular text', () => {
      expect(patterns.hasQuestionPrompt('I completed the task.')).toBe(false)
    })
  })

  describe('detectActivityDetail', () => {
    it('should detect compacting', () => {
      expect(patterns.detectActivityDetail('Compacting conversation')).toBe('compacting')
    })

    it('should detect using_tools with ● pattern', () => {
      expect(patterns.detectActivityDetail('● Bash executing')).toBe('using_tools')
    })

    it('should default to thinking', () => {
      expect(patterns.detectActivityDetail('✽ Working…')).toBe('thinking')
    })
  })

  describe('getPatterns', () => {
    it('should return pattern definitions', () => {
      const defs = patterns.getPatterns()

      expect(defs.length).toBeGreaterThan(0)
      expect(defs.some(p => p.name === 'thinking')).toBe(true)
      expect(defs.some(p => p.name === 'tool_running')).toBe(true)
      expect(defs.some(p => p.name === 'hook_running')).toBe(true)
      expect(defs.some(p => p.name === 'stopped')).toBe(true)
    })

    it('should include pattern regex', () => {
      const defs = patterns.getPatterns()
      const thinking = defs.find(p => p.name === 'thinking')

      expect(thinking?.pattern).toBeInstanceOf(RegExp)
    })

    it('should include descriptions', () => {
      const defs = patterns.getPatterns()

      defs.forEach(def => {
        expect(def.description).toBeDefined()
        expect(typeof def.description).toBe('string')
      })
    })
  })
})
