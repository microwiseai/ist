import { describe, it, expect, beforeEach } from 'vitest'
import { CodexPatterns } from './CodexPatterns.js'

describe('CodexPatterns', () => {
  let patterns: CodexPatterns

  beforeEach(() => {
    patterns = new CodexPatterns()
  })

  // ==========================================================================
  // isThinking - Codex framework active indicator
  // ==========================================================================

  describe('isThinking', () => {
    it('should detect Working indicator with timer', () => {
      expect(patterns.isThinking('• Working (7s • esc to interrupt)')).toBe(true)
    })

    it('should detect Working indicator with longer timer', () => {
      expect(patterns.isThinking('• Working (123s • esc to interrupt)')).toBe(true)
    })

    it('should detect esc to interrupt without depending on wording', () => {
      expect(patterns.isThinking('• Anything here (7s • esc to interrupt)')).toBe(true)
    })

    it('should detect esc to interrupt in multiline context', () => {
      const content = 'Some output\n• Working (3s • esc to interrupt)\nmore text'
      expect(patterns.isThinking(content)).toBe(true)
    })

    it('should NOT detect completed response as thinking', () => {
      // This was the old PLANNING_INDICATOR false positive
      expect(patterns.isThinking("• hello.txt is present. I'm removing only that file now.")).toBe(
        false
      )
    })

    it('should NOT detect tool completion as thinking', () => {
      expect(patterns.isThinking('• Explored')).toBe(false)
    })

    it('should NOT detect specific planning text as thinking', () => {
      expect(patterns.isThinking("• I'll inspect hello.txt...")).toBe(false)
      expect(patterns.isThinking('• Let me inspect hello.txt...')).toBe(false)
      expect(patterns.isThinking('• First, I will inspect hello.txt...')).toBe(false)
    })

    it('should NOT match idle/empty content', () => {
      expect(patterns.isThinking('')).toBe(false)
      expect(patterns.isThinking('some random text')).toBe(false)
    })
  })

  // ==========================================================================
  // isToolRunning
  // ==========================================================================

  describe('isToolRunning', () => {
    it('should preserve interface but only detect framework active indicator', () => {
      expect(patterns.isToolRunning('• Working (7s • esc to interrupt)')).toBe(true)
    })

    it('should NOT detect specific tool output verbs', () => {
      expect(patterns.isToolRunning('• Running rm hello.txt')).toBe(false)
      expect(patterns.isToolRunning('• Ran pwd && rg --files')).toBe(false)
      expect(patterns.isToolRunning('• Added hello.txt (+1 -0)')).toBe(false)
      expect(patterns.isToolRunning('• Explored')).toBe(false)
      expect(patterns.isToolRunning('  └ List ls -la')).toBe(false)
      expect(patterns.isToolRunning('  └ Read hello.txt')).toBe(false)
    })

    it('should NOT match empty content', () => {
      expect(patterns.isToolRunning('')).toBe(false)
    })
  })

  // ==========================================================================
  // isHookRunning
  // ==========================================================================

  describe('isHookRunning', () => {
    it('should always return false (Codex has no hooks)', () => {
      expect(patterns.isHookRunning('any content')).toBe(false)
    })
  })

  // ==========================================================================
  // isStopped
  // ==========================================================================

  describe('isStopped', () => {
    it('should detect canceled request', () => {
      expect(patterns.isStopped('✗ You canceled the request to run rm hello.txt')).toBe(true)
    })

    it('should detect conversation interrupted', () => {
      expect(
        patterns.isStopped(
          '■ Conversation interrupted - tell the model what to do differently.'
        )
      ).toBe(true)
    })

    it('should NOT detect generic code errors as stopped', () => {
      expect(patterns.isStopped('Error: something failed')).toBe(false)
      expect(patterns.isStopped('tests failed because Error: boom')).toBe(false)
    })

    it('should NOT match normal content', () => {
      expect(patterns.isStopped('• Working (3s • esc to interrupt)')).toBe(false)
      expect(patterns.isStopped('')).toBe(false)
    })
  })

  // ==========================================================================
  // hasPermissionPrompt
  // ==========================================================================

  describe('hasPermissionPrompt', () => {
    it('should detect trust prompt', () => {
      expect(
        patterns.hasPermissionPrompt('Do you trust the contents of this directory?')
      ).toBe(true)
    })

    it('should detect command approval', () => {
      expect(
        patterns.hasPermissionPrompt('Would you like to run the following command?')
      ).toBe(true)
    })

    it('should detect approval choice', () => {
      expect(patterns.hasPermissionPrompt('  › 1. Yes, proceed (y)')).toBe(true)
    })

    it('should detect confirm prompt', () => {
      expect(
        patterns.hasPermissionPrompt('Press enter to confirm or esc to cancel')
      ).toBe(true)
    })

    it('should detect multiline approval menu', () => {
      const content = [
        'Would you like to run the following command?',
        '  rm hello.txt',
        "  › 1. Yes, proceed (y)",
        "    2. Yes, and don't ask again for this tool (p)",
        '    3. No, skip this step (esc)',
        'Press enter to confirm or esc to cancel'
      ].join('\n')
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })

    it('should NOT match normal content', () => {
      expect(patterns.hasPermissionPrompt('')).toBe(false)
      expect(patterns.hasPermissionPrompt('some random text')).toBe(false)
    })
  })

  // ==========================================================================
  // hasQuestionPrompt
  // ==========================================================================

  describe('hasQuestionPrompt', () => {
    it('should detect command approval as question', () => {
      expect(
        patterns.hasQuestionPrompt('Would you like to run the following command?')
      ).toBe(true)
    })

    it('should NOT false positive on random question marks', () => {
      expect(patterns.hasQuestionPrompt('What is this? › something')).toBe(false)
    })
  })

  // ==========================================================================
  // hasActiveIndicator
  // ==========================================================================

  describe('hasActiveIndicator', () => {
    it('should return true for framework active indicator', () => {
      expect(patterns.hasActiveIndicator('• Working (3s • esc to interrupt)')).toBe(true)
    })

    it('should return false for specific tool output', () => {
      expect(patterns.hasActiveIndicator('• Running rm hello.txt')).toBe(false)
      expect(patterns.hasActiveIndicator('• Ran pwd && rg --files')).toBe(false)
    })

    it('should return false for idle', () => {
      expect(patterns.hasActiveIndicator('')).toBe(false)
    })
  })

  // ==========================================================================
  // getLastActiveIndicatorLine
  // ==========================================================================

  describe('getLastActiveIndicatorLine', () => {
    it('should find Working indicator line', () => {
      const content = 'line0\n• Working (5s • esc to interrupt)\nline2'
      expect(patterns.getLastActiveIndicatorLine(content)).toBe(1)
    })

    it('should find last active line when multiple exist', () => {
      const content = [
        '• Working (1s • esc to interrupt)',
        '• Explored',
        '  └ Read hello.txt',
        '• Working (3s • esc to interrupt)'
      ].join('\n')
      expect(patterns.getLastActiveIndicatorLine(content)).toBe(3)
    })

    it('should NOT find Running command line', () => {
      const content = 'output\n• Running rm hello.txt\nmore'
      expect(patterns.getLastActiveIndicatorLine(content)).toBe(-1)
    })

    it('should return -1 when no active indicator', () => {
      expect(patterns.getLastActiveIndicatorLine('no indicators here')).toBe(-1)
      expect(patterns.getLastActiveIndicatorLine('')).toBe(-1)
    })
  })

  // ==========================================================================
  // getLastPermissionLine
  // ==========================================================================

  describe('getLastPermissionLine', () => {
    it('should find trust prompt line', () => {
      const content = 'line0\nDo you trust the contents of this directory?\nline2'
      expect(patterns.getLastPermissionLine(content)).toBe(1)
    })

    it('should find approval choice line', () => {
      const content = [
        'Would you like to run the following command?',
        '  rm hello.txt',
        '  › 1. Yes, proceed (y)',
        '    2. No (esc)'
      ].join('\n')
      // Last permission line is the approval choice at index 2
      expect(patterns.getLastPermissionLine(content)).toBe(2)
    })

    it('should find confirm prompt line', () => {
      const content = 'stuff\nPress enter to confirm or esc to cancel\nmore'
      expect(patterns.getLastPermissionLine(content)).toBe(1)
    })

    it('should return -1 when no permission prompt', () => {
      expect(patterns.getLastPermissionLine('no prompts')).toBe(-1)
      expect(patterns.getLastPermissionLine('')).toBe(-1)
    })
  })

  // ==========================================================================
  // getPatterns
  // ==========================================================================

  describe('getPatterns', () => {
    it('should return all pattern definitions', () => {
      const pats = patterns.getPatterns()
      expect(pats.length).toBeGreaterThan(0)
      const names = pats.map((p: { name: string }) => p.name)
      expect(names).toContain('working')
      expect(names).toContain('esc_to_interrupt')
      expect(names).toContain('canceled')
      expect(names).toContain('interrupted')
      expect(names).toContain('trust_prompt')
      expect(names).toContain('command_approval')
    })
  })

  // ==========================================================================
  // Real-world scenario tests
  // ==========================================================================

  describe('real-world scenarios', () => {
    it('should correctly identify busy state during tool execution', () => {
      const content = [
        '• Explored',
        '  └ List ls -la',
        '  └ Read hello.txt',
        '• Working (7s • esc to interrupt)'
      ].join('\n')

      expect(patterns.isThinking(content)).toBe(true)
      expect(patterns.isToolRunning(content)).toBe(true)
      expect(patterns.isStopped(content)).toBe(false)
      expect(patterns.hasPermissionPrompt(content)).toBe(false)
      expect(patterns.getLastActiveIndicatorLine(content)).toBe(3)
    })

    it('should correctly identify permission prompt state', () => {
      const content = [
        '• Explored',
        '  └ Read hello.txt',
        '',
        'Would you like to run the following command?',
        '  rm hello.txt',
        '  › 1. Yes, proceed (y)',
        "    2. Yes, and don't ask again for this tool (p)",
        '    3. No, skip this step (esc)',
        'Press enter to confirm or esc to cancel'
      ].join('\n')

      expect(patterns.hasPermissionPrompt(content)).toBe(true)
      expect(patterns.getLastPermissionLine(content)).toBe(8) // confirm prompt
      expect(patterns.getLastActiveIndicatorLine(content)).toBe(-1) // explored is not active
    })

    it('should correctly identify interrupted state', () => {
      const content = [
        '• Running rm hello.txt',
        '✗ You canceled the request to run rm hello.txt',
        '■ Conversation interrupted - tell the model what to do differently.'
      ].join('\n')

      expect(patterns.isStopped(content)).toBe(true)
    })

    it('should distinguish active from completed tool output', () => {
      // Completed tool output is not a framework-level active indicator.
      const completedContent = [
        '• Ran pwd && rg --files',
        '  └ List ls -la',
        '',
        "• hello.txt is present. I'm removing only that file now."
      ].join('\n')

      expect(patterns.isToolRunning(completedContent)).toBe(false)
      expect(patterns.isThinking(completedContent)).toBe(false)
    })
  })
})
