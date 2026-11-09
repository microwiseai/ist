import { describe, it, expect, beforeEach } from 'vitest'
import { ClaudePatterns } from './ClaudePatterns'

/**
 * Tests adapted from ccmanager/src/services/stateDetector/claude.test.ts
 *
 * Maps ccmanager states to our pattern methods:
 * - waiting_input → hasPermissionPrompt() = true
 * - busy → isThinking() or isHookRunning() = true
 * - idle → all false
 *
 * NOTE: tool-running ("⎿ Running…") detection was removed for Claude — status now
 * uses the DONE-indicator model. isToolRunning() no longer exists on ClaudePatterns.
 */

describe('ClaudePatterns', () => {
  let patterns: ClaudePatterns

  beforeEach(() => {
    patterns = new ClaudePatterns()
  })

  describe('busy detection (isThinking)', () => {
    it('should detect "✽ Working…" as thinking', () => {
      const content = '✽ Working… (esc to interrupt)'
      expect(patterns.isThinking(content)).toBe(true)
    })

    it('should detect "✢ Concocting…" as thinking', () => {
      const content = '✢ Concocting… (esc to interrupt · 7m 14s)'
      expect(patterns.isThinking(content)).toBe(true)
    })

    it('should detect "✶ Thinking…" as thinking', () => {
      const content = '✶ Thinking… (esc to interrupt)'
      expect(patterns.isThinking(content)).toBe(true)
    })

    it('should not detect completed indicators as thinking', () => {
      const content = '○ Completed task\nReady for next command'
      expect(patterns.isThinking(content)).toBe(false)
    })
  })

  describe('hook running detection (isHookRunning)', () => {
    it('should detect "Running Hooks…" as hook running', () => {
      const content = 'Running PreCommitHooks…\nChecking files'
      expect(patterns.isHookRunning(content)).toBe(true)
    })

    it('should detect "Running hooks..." with dots', () => {
      const content = 'Running hooks...\nLinting'
      expect(patterns.isHookRunning(content)).toBe(true)
    })
  })

  describe('waiting_input detection (hasPermissionPrompt)', () => {
    it('should detect "(y/n)" prompt', () => {
      const content = 'Do you want to continue? (y/n)'
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })

    it('should detect "(yes/no)" prompt', () => {
      const content = 'Apply changes? (yes/no)'
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })

    it('should detect menu prompt with "❯ Yes"', () => {
      const content = [
        'Do you want to make this edit?',
        '❯ 1. Yes',
        '  2. No',
      ].join('\n')
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })

    it('should detect "Do you want to" with ❯', () => {
      const content = [
        'Do you want to continue?',
        '❯ Yes',
        '  No',
      ].join('\n')
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })

    it('should detect "Enter to select" prompt', () => {
      const content = 'Select an option:\n❯ Option 1\n  Option 2\nEnter to select'
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })

    it('should detect "Esc to cancel" with menu cursor', () => {
      const content = '❯ Yes\n  No\nEsc to cancel'
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })
  })

  describe('question prompt detection (hasQuestionPrompt)', () => {
    it('should detect "Would you like" question', () => {
      const content = 'Would you like me to continue?'
      expect(patterns.hasQuestionPrompt(content)).toBe(true)
    })

    it('should detect "Which" question', () => {
      const content = 'Which option do you prefer?'
      expect(patterns.hasQuestionPrompt(content)).toBe(true)
    })

    it('should detect "How would you" question', () => {
      const content = 'How would you like to proceed?'
      expect(patterns.hasQuestionPrompt(content)).toBe(true)
    })
  })

  describe('idle detection', () => {
    it('should return false for all indicators when idle', () => {
      const content = 'Command completed successfully\nReady for next command\n> '

      expect(patterns.isThinking(content)).toBe(false)
      expect(patterns.isHookRunning(content)).toBe(false)
      expect(patterns.hasPermissionPrompt(content)).toBe(false)
    })

    it('should handle empty content', () => {
      const content = ''

      expect(patterns.isThinking(content)).toBe(false)
      expect(patterns.isHookRunning(content)).toBe(false)
      expect(patterns.hasPermissionPrompt(content)).toBe(false)
    })
  })

  describe('stopped detection (isStopped)', () => {
    it('should detect "Interrupted" in last 5 lines', () => {
      const content = 'Some output\nMore output\nInterrupted\nDone'
      expect(patterns.isStopped(content)).toBe(true)
    })

    it('should detect "Thought for N" pattern', () => {
      const content = 'Processing\nThought for 5\nCompleted'
      expect(patterns.isStopped(content)).toBe(true)
    })

    it('should not detect stopped when not in last 5 lines', () => {
      const content = [
        'Interrupted',
        'Line 1',
        'Line 2',
        'Line 3',
        'Line 4',
        'Line 5',
        'Line 6',
      ].join('\n')
      expect(patterns.isStopped(content)).toBe(false)
    })
  })

  describe('extended methods', () => {
    it('hasActiveIndicator should return true when thinking', () => {
      const content = '✽ Working… (esc to interrupt)'
      expect(patterns.hasActiveIndicator(content)).toBe(true)
    })

    it('hasActiveIndicator should return true when hook running', () => {
      const content = 'Running Hooks…\nLinting files'
      expect(patterns.hasActiveIndicator(content)).toBe(true)
    })

    it('hasActiveIndicator should return false when idle', () => {
      const content = 'Ready for input\n> '
      expect(patterns.hasActiveIndicator(content)).toBe(false)
    })

    it('getLastActiveIndicatorLine should find thinking line', () => {
      const content = 'Line 0\n✽ Working… (esc)\nLine 2\nLine 3'
      const lineIndex = patterns.getLastActiveIndicatorLine(content)
      expect(lineIndex).toBe(1)
    })

    it('getLastActiveIndicatorLine should return -1 when no indicator', () => {
      const content = 'Line 0\nLine 1\nLine 2'
      const lineIndex = patterns.getLastActiveIndicatorLine(content)
      expect(lineIndex).toBe(-1)
    })
  })

  describe('getLastSpinnerLine (DONE-indicator model)', () => {
    it('classifies a live spinner line as "live"', () => {
      const content = 'output\n✻ Effecting… (2m 34s · ↓ 8.7k tokens)\n'
      const sp = patterns.getLastSpinnerLine(content)
      expect(sp).toEqual({ index: 1, kind: 'live' })
    })

    it('classifies a done-summary line as "done"', () => {
      const content = 'output\n✻ Worked for 7m 35s\n'
      const sp = patterns.getLastSpinnerLine(content)
      expect(sp).toEqual({ index: 1, kind: 'done' })
    })

    it('matches done summaries with random verbs and varied durations', () => {
      expect(patterns.getLastSpinnerLine('✻ Cooked for 29s')?.kind).toBe('done')
      expect(patterns.getLastSpinnerLine('✻ Baked for 15s')?.kind).toBe('done')
      expect(patterns.getLastSpinnerLine('✻ Crunched for 1m 58s')?.kind).toBe('done')
    })

    it('returns the BOTTOM-MOST spinner-form line (stale live above done)', () => {
      const content = [
        '✻ license-mgr 회신 대기 중… (29s · ↓ 1.9k tokens)', // stale live, high up
        '  some output',
        '  more output',
        '✻ Cooked for 29s', // done summary is the lowest spinner-form line
        '  9 tasks (3 done)',
      ].join('\n')
      const sp = patterns.getLastSpinnerLine(content)
      expect(sp?.kind).toBe('done')
      expect(sp?.index).toBe(3)
    })

    it('returns live when the lowest spinner-form line is a live spinner', () => {
      const content = [
        '✻ Worked for 1m 55s', // earlier done
        '  output',
        '✽ Ionizing… (18m 48s · ↓ 6.1k tokens)', // live is now lowest
      ].join('\n')
      const sp = patterns.getLastSpinnerLine(content)
      expect(sp).toEqual({ index: 2, kind: 'live' })
    })

    it('prefers live over done when a single line could match both ("for N…")', () => {
      const content = '✻ Waiting for 3 things…'
      expect(patterns.getLastSpinnerLine(content)?.kind).toBe('live')
    })

    it('skips stray bullets / prose and keeps scanning upward', () => {
      const content = [
        '✻ Churned for 42s', // the real done summary
        '* this is a bullet point in prose, not a spinner',
        '· another prose bullet without ellipsis',
      ].join('\n')
      const sp = patterns.getLastSpinnerLine(content)
      expect(sp?.kind).toBe('done')
      expect(sp?.index).toBe(0)
    })

    it('returns null when there is no spinner-form line', () => {
      const content = 'Command completed\nReady for input\n> '
      expect(patterns.getLastSpinnerLine(content)).toBeNull()
    })

    it('does not treat "Running Hooks…" (no spinner glyph) as a spinner line', () => {
      const content = 'Running Hooks…\nLinting files'
      expect(patterns.getLastSpinnerLine(content)).toBeNull()
    })
  })

  describe('getPatterns', () => {
    it('should return array of pattern definitions', () => {
      const patternDefs = patterns.getPatterns()

      expect(Array.isArray(patternDefs)).toBe(true)
      expect(patternDefs.length).toBeGreaterThan(0)

      patternDefs.forEach(p => {
        expect(p).toHaveProperty('name')
        expect(p).toHaveProperty('pattern')
        expect(p).toHaveProperty('description')
      })
    })
  })
})
