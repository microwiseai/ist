import { describe, it, expect, beforeEach } from 'vitest'
import { CopilotPatterns } from './CopilotPatterns'

/**
 * Tests for CopilotPatterns.
 *
 * Two groups of cases:
 * - PORTED from ccmanager/src/services/stateDetector/github-copilot.test.ts
 *   (legacy patterns: "confirm with … enter", "│ do you want", "esc to cancel").
 * - MEASURED from @github/copilot v1.0.76 app.js bundle / live runs
 *   (approval box "Allow once" / "Always allow" / "Deny", "Execute shell
 *   command", activity words "Thinking" / "Working" / "Generating").
 *
 * State mapping:
 * - waiting_input → hasPermissionPrompt() / hasQuestionPrompt() = true
 * - busy          → isThinking() = true
 * - idle          → all false
 */
describe('CopilotPatterns', () => {
  let patterns: CopilotPatterns

  beforeEach(() => {
    patterns = new CopilotPatterns()
  })

  describe('permission detection (MEASURED v1.0.76 approval box)', () => {
    it('should detect "Allow once" approval option', () => {
      const content = ['Execute shell command', '> Allow once', '  Always allow', '  Deny'].join('\n')
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })

    it('should detect "Always allow" approval option', () => {
      const content = 'Allow Copilot to run this?\n  Always allow\n'
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })

    it('should detect "Execute shell command" permission title', () => {
      const content = 'Execute shell command\n  echo hi > file.txt'
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })

    it('should detect "No, and tell Copilot" reject-with-reason line', () => {
      const content = 'No, and tell Copilot what to do differently'
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })

    it('should be case-insensitive for "ALLOW ONCE"', () => {
      const content = 'ALLOW ONCE'
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })
  })

  describe('permission detection (LIVE-MEASURED v1.0.76 — authoritative)', () => {
    // Verbatim from a real interactive copilot session (tmux capture).
    const LIVE_APPROVAL_BOX = [
      'Remove the specified temporary path (safe; under /tmp)',
      '│ rm -rf /tmp/smon-nonexistent-probe-xyz │',
      'Do you want to run this command?',
      '❯ 1. Yes',
      "  2. Yes, and don't ask again for `rm` in this repo (~/manager24/.../smon-cli)",
      '  3. No, and tell Copilot what to do differently (Esc to stop)',
      '↑/↓ to navigate · enter to select · esc to cancel',
    ].join('\n')

    it('detects the live approval box via "Do you want to run this command?"', () => {
      expect(patterns.hasPermissionPrompt(LIVE_APPROVAL_BOX)).toBe(true)
    })

    it('also matches the live "No, and tell Copilot …" reject line', () => {
      expect(patterns.hasPermissionPrompt('3. No, and tell Copilot what to do differently (Esc to stop)')).toBe(true)
    })

    it('permission takes priority over busy on the live box (isThinking=false)', () => {
      expect(patterns.isThinking(LIVE_APPROVAL_BOX)).toBe(false)
    })

    it('is NOT idle while the live approval box is shown', () => {
      expect(patterns.isStopped(LIVE_APPROVAL_BOX)).toBe(false)
    })
  })

  describe('busy detection (LIVE-MEASURED v1.0.76)', () => {
    // Real live busy footer: "◉ Working esc interrupt" (no "Esc to cancel/stop").
    const LIVE_BUSY = '◉ Working esc interrupt                     Auto → gpt-5-mini'

    it('detects live "Working esc interrupt" as busy', () => {
      expect(patterns.isThinking(LIVE_BUSY)).toBe(true)
    })

    it('classifies live busy as tool running (Working)', () => {
      expect(patterns.isToolRunning(LIVE_BUSY)).toBe(true)
    })

    it('matches the bare "esc interrupt" interrupt hint (no "to")', () => {
      expect(patterns.isThinking('◎ esc interrupt')).toBe(true)
    })

    it('still matches the older "Esc to cancel" / "Esc to stop" forms', () => {
      expect(patterns.isThinking('processing… Esc to cancel')).toBe(true)
      expect(patterns.isThinking('processing… Esc to stop')).toBe(true)
    })

    it('is not stopped while live busy', () => {
      expect(patterns.isStopped(LIVE_BUSY)).toBe(false)
    })
  })

  describe('permission detection (LEGACY ccmanager ports)', () => {
    // Ported from github-copilot.test.ts
    it('detects "Do you want" prompt (case insensitive)', () => {
      const content = ['Running GitHub Copilot CLI...', '│ DO YOU WANT to run this command?', '│ > '].join('\n')
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })

    it('detects "Confirm with Y Enter" pattern', () => {
      const content = 'Some output\nConfirm with Y Enter'
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })

    it('detects "Confirm with Shift + Y Enter" (longer text)', () => {
      const content = 'Some output\nConfirm with Shift + Y Enter'
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })
  })

  describe('busy detection (isThinking)', () => {
    it('should detect "Esc to cancel" as busy (MEASURED + legacy)', () => {
      const content = 'Working on it...\nEsc to cancel'
      expect(patterns.isThinking(content)).toBe(true)
    })

    it('should detect "Esc to stop" as busy (MEASURED)', () => {
      const content = 'Thinking...\nEsc to stop'
      expect(patterns.isThinking(content)).toBe(true)
    })

    it('should detect "Thinking" activity word', () => {
      const content = 'Thinking...'
      expect(patterns.isThinking(content)).toBe(true)
    })

    it('should detect "Generating" activity word', () => {
      const content = 'Generating response'
      expect(patterns.isThinking(content)).toBe(true)
    })

    it('should NOT be busy when a permission prompt is present (priority)', () => {
      // Ported priority case: "Confirm with ... Enter" over busy state
      const content = 'Esc to cancel\nConfirm with Y Enter'
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
      expect(patterns.isThinking(content)).toBe(false)
    })

    it('should prioritize waiting_input over busy (Do you want + Esc to cancel)', () => {
      const content = 'Press Esc to cancel\n│ Do you want to continue?'
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
      expect(patterns.isThinking(content)).toBe(false)
    })
  })

  describe('tool running detection (isToolRunning)', () => {
    it('should detect tool running when "Working" + interrupt present', () => {
      const content = 'Working\nEsc to cancel'
      expect(patterns.isToolRunning(content)).toBe(true)
    })

    it('should detect tool running with shell command marker', () => {
      const content = 'Working\n$ npm install\nEsc to cancel'
      expect(patterns.isToolRunning(content)).toBe(true)
    })

    it('should NOT be tool running when only Thinking', () => {
      const content = 'Thinking...\nEsc to cancel'
      expect(patterns.isToolRunning(content)).toBe(false)
    })
  })

  describe('idle detection', () => {
    it('returns busy=false and permission=false when idle', () => {
      // Ported: "GitHub Copilot CLI ready" idle case
      const content = 'GitHub Copilot CLI ready.\nType a command to begin.'
      expect(patterns.isThinking(content)).toBe(false)
      expect(patterns.hasPermissionPrompt(content)).toBe(false)
      expect(patterns.isStopped(content)).toBe(true)
    })

    it('should handle empty content as idle', () => {
      const content = ''
      expect(patterns.isThinking(content)).toBe(false)
      expect(patterns.hasPermissionPrompt(content)).toBe(false)
      expect(patterns.isStopped(content)).toBe(true)
    })

    it('should NOT be stopped while busy', () => {
      const content = 'Thinking...\nEsc to cancel'
      expect(patterns.isStopped(content)).toBe(false)
    })

    it('should NOT be stopped while a permission prompt is shown', () => {
      const content = 'Execute shell command\n> Allow once'
      expect(patterns.isStopped(content)).toBe(false)
    })
  })

  describe('question prompt detection (hasQuestionPrompt)', () => {
    it('should detect a standalone Y / N binary confirm', () => {
      const content = 'Proceed?\nEnter to select · Y / N'
      expect(patterns.hasQuestionPrompt(content)).toBe(true)
    })

    it('should NOT flag Y/N as question when it is a tool-permission box', () => {
      const content = 'Execute shell command\nAllow once · Y / N'
      // Permission takes precedence; question prompt should be false.
      expect(patterns.hasQuestionPrompt(content)).toBe(false)
      expect(patterns.hasPermissionPrompt(content)).toBe(true)
    })
  })

  describe('detectDetail', () => {
    // detail detection removed — always returns null (remove-detail refactor,
    // matches codex/gemini). isThinking/isToolRunning carry the busy signal.
    it('always returns null (detail detection removed)', () => {
      expect(patterns.detectDetail('Thinking...\nEsc to cancel')).toBeNull()
      expect(patterns.detectDetail('Working\n$ ls\nEsc to cancel')).toBeNull()
      expect(patterns.detectDetail('Ready')).toBeNull()
      expect(patterns.detectDetail('Execute shell command\nAllow once')).toBeNull()
    })
  })

  describe('getPatterns', () => {
    it('should return an array of pattern definitions', () => {
      const defs = patterns.getPatterns()
      expect(Array.isArray(defs)).toBe(true)
      expect(defs.length).toBeGreaterThan(0)
      defs.forEach(p => {
        expect(p).toHaveProperty('name')
        expect(p).toHaveProperty('pattern')
        expect(p).toHaveProperty('description')
      })
    })
  })

  describe('extended helpers', () => {
    it('hasActiveIndicator true while busy', () => {
      expect(patterns.hasActiveIndicator('Thinking...\nEsc to cancel')).toBe(true)
    })

    it('getLastActiveIndicatorLine returns the busy line index', () => {
      const content = ['line0', 'Esc to cancel', 'line2'].join('\n')
      expect(patterns.getLastActiveIndicatorLine(content)).toBe(1)
    })

    it('getLastPermissionLine returns the permission line index', () => {
      const content = ['line0', 'line1', 'Allow once'].join('\n')
      expect(patterns.getLastPermissionLine(content)).toBe(2)
    })

    it('getLastActiveIndicatorLine returns -1 when no busy indicator', () => {
      expect(patterns.getLastActiveIndicatorLine('nothing here')).toBe(-1)
    })
  })
})
