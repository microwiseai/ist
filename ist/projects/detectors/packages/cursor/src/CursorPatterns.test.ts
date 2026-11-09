import { describe, it, expect, beforeEach } from 'vitest'
import { CursorPatterns } from './CursorPatterns'

/**
 * Tests adapted from ccmanager/src/services/stateDetector/cursor.test.ts
 *
 * Maps ccmanager states to our pattern methods:
 * - waiting_input → hasPermissionPrompt() = true
 * - busy → isThinking() = true (ctrl+c to stop pattern)
 * - idle → all false
 */

describe('CursorPatterns', () => {
  let patterns: CursorPatterns

  beforeEach(() => {
    patterns = new CursorPatterns()
  })

  describe('waiting_input detection (hasPermissionPrompt)', () => {
    it('should detect "(y) (enter)" pattern', () => {
      const content = 'Some output\nApply changes? (y) (enter)\n> '
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })

    it('should detect "(Y) (ENTER)" case insensitive', () => {
      const content = 'Some output\nContinue? (Y) (ENTER)\n> '
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })

    it('should detect "Keep (n)" pattern', () => {
      const content = 'Changes detected\nKeep (n) or replace?\n> '
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })

    it('should detect "KEEP (N)" case insensitive', () => {
      const content = 'Some output\nKEEP (N) current version?\n> '
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })

    it('should detect "Auto ... (shift+tab)" pattern', () => {
      const content = 'Some output\nAuto apply changes (shift+tab)\n> '
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })

    it('should detect "AUTO ... (SHIFT+TAB)" case insensitive', () => {
      const content = 'Some output\nAUTO COMPLETE (SHIFT+TAB)\n> '
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })
  })

  describe('busy detection (isThinking)', () => {
    it('should detect "ctrl+c to stop" pattern', () => {
      const content = 'Processing...\nPress ctrl+c to stop\nWorking...'
      expect(patterns.isThinking(content)).toBe(true)
    })

    it('should detect "CTRL+C TO STOP" case insensitive', () => {
      const content = 'Running...\nPRESS CTRL+C TO STOP\nProcessing...'
      expect(patterns.isThinking(content)).toBe(true)
    })

    it('should not detect busy when waiting_input patterns present', () => {
      const content = 'ctrl+c to stop\n(y) (enter)'
      // waiting_input takes priority
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
      expect(patterns.isThinking(content)).toBe(false)
    })
  })

  describe('idle detection', () => {
    it('should return false for all indicators when idle', () => {
      const content = 'Normal output\nSome message\nReady'

      expect(patterns.isThinking(content)).toBe(false)
      expect(patterns.hasPermissionPrompt(content)).toBe(false)
    })

    it('should handle empty content', () => {
      const content = ''

      expect(patterns.isThinking(content)).toBe(false)
      expect(patterns.hasPermissionPrompt(content)).toBe(false)
    })

    it('should detect idle prompt "→ Add a follow-up"', () => {
      const content = [
        'Some output',
        '┌───────────────────────────────────────┐',
        '│ → Add a follow-up                    │',
        '└───────────────────────────────────────┘',
      ].join('\n')

      expect(patterns.isStopped(content)).toBe(true)
    })
  })

  describe('priority: waiting_input > busy', () => {
    it('should prioritize waiting_input over busy', () => {
      const content = 'ctrl+c to stop\n(y) (enter)'

      expect(patterns.hasPermissionPrompt(content)).toBe(true)
      expect(patterns.isThinking(content)).toBe(false)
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
