import { describe, it, expect, beforeEach } from 'vitest'
import { CodexDetector } from './CodexDetector.js'

describe('CodexDetector', () => {
  let detector: CodexDetector

  beforeEach(() => {
    detector = new CodexDetector()
  })

  describe('basic detection', () => {
    it('should detect idle state for empty output', () => {
      const result = detector.detect('')
      expect(result.primary).toBe('idle')
      expect(result.cliType).toBe('codex')
    })

    it('should detect idle for content with no indicators', () => {
      const result = detector.detect('some random terminal output\nnothing special here')
      expect(result.primary).toBe('idle')
    })
  })

  describe('active detection', () => {
    it('should detect active when Working indicator present', () => {
      const output = [
        '• Explored',
        '  └ Read hello.txt',
        '• Working (7s • esc to interrupt)'
      ].join('\n')

      const result = detector.detect(output)
      expect(result.primary).toBe('active')
      expect(result.isProcessing).toBe(true)
    })

    it('should NOT detect active from specific thinking text', () => {
      const output = "• I'll inspect hello.txt and check the contents"
      const result = detector.detect(output)
      expect(result.primary).toBe('idle')
    })

    it('should NOT detect active from specific tool running text', () => {
      const output = '• Running rm hello.txt'
      const result = detector.detect(output)
      expect(result.primary).toBe('idle')
    })

    it('should NOT detect active for tool tree output near bottom', () => {
      const lines = Array(5).fill('some output')
      lines.push('• Explored')
      lines.push('  └ List ls -la')
      const output = lines.join('\n')

      const result = detector.detect(output)
      expect(result.primary).toBe('idle')
    })

    it('should detect active from esc to interrupt even without exact Working text', () => {
      const output = '• Let me check this (7s • esc to interrupt)'
      const result = detector.detect(output)
      expect(result.primary).toBe('active')
    })
  })

  describe('waiting detection', () => {
    it('should detect waiting for trust prompt', () => {
      const output = [
        'OpenAI Codex',
        '',
        'Do you trust the contents of this directory?',
        '  › 1. Yes, proceed (y)',
        "    2. Yes, and don't ask again (p)",
        '    3. No (esc)',
        'Press enter to confirm or esc to cancel'
      ].join('\n')

      const result = detector.detect(output)
      expect(result.primary).toBe('waiting')
    })

    it('should detect waiting for command approval', () => {
      // Tool output (Explored/tree) happened earlier, then permission prompt appears
      // Position-based: permission line (6) is after any active line
      const output = [
        'Some previous output',
        '',
        'Would you like to run the following command?',
        '  rm hello.txt',
        '  › 1. Yes, proceed (y)',
        '    2. No, skip this step (esc)',
        'Press enter to confirm or esc to cancel'
      ].join('\n')

      const result = detector.detect(output)
      expect(result.primary).toBe('waiting')
    })
  })

  describe('stopped/idle detection', () => {
    it('should detect idle when canceled', () => {
      const output = [
        '• Running rm hello.txt',
        '✗ You canceled the request to run rm hello.txt'
      ].join('\n')

      const result = detector.detect(output)
      expect(result.primary).toBe('idle')
    })

    it('should prioritize canceled over lingering permission prompt', () => {
      const output = [
        'Would you like to run the following command?',
        '  rm hello.txt',
        '  › 1. Yes, proceed (y)',
        '    2. No, skip this step (esc)',
        'Press enter to confirm or esc to cancel',
        '',
        '✗ You canceled the request to run rm hello.txt'
      ].join('\n')

      const result = detector.detect(output)
      expect(result.primary).toBe('idle')
    })

    it('should detect idle when conversation interrupted', () => {
      const output = '■ Conversation interrupted - tell the model what to do differently.'
      const result = detector.detect(output)
      expect(result.primary).toBe('idle')
    })
  })

  describe('position-based priority', () => {
    it('should prioritize active when active line is after permission line', () => {
      const output = [
        'Do you trust the contents of this directory?',
        '  › 1. Yes, proceed (y)',
        'Press enter to confirm or esc to cancel',
        '',
        '• Working (3s • esc to interrupt)'
      ].join('\n')

      const result = detector.detect(output)
      expect(result.primary).toBe('active')
    })

    it('should prioritize active when framework active marker is still present', () => {
      const output = [
        '• Working (3s • esc to interrupt)',
        '',
        'Would you like to run the following command?',
        '  rm hello.txt',
        '  › 1. Yes, proceed (y)',
        'Press enter to confirm or esc to cancel'
      ].join('\n')

      const result = detector.detect(output)
      expect(result.primary).toBe('active')
    })
  })

  describe('stale indicator detection', () => {
    it('should ignore active indicators outside the recent window', () => {
      const output = Array(80).fill('line').join('\n') +
        '\n• Working (3s • esc to interrupt)\n' +
        Array(20).fill('other output line here').join('\n')

      const result = detector.detect(output)
      expect(result.primary).toBe('idle')
    })
  })

  describe('needsAnsiAnalysis', () => {
    it('should always return false for Codex', () => {
      expect(detector.needsAnsiAnalysis('any content')).toBe(false)
      expect(detector.needsAnsiAnalysis('• Working (3s • esc to interrupt)')).toBe(false)
    })
  })

  describe('reset', () => {
    it('should reset detector state', () => {
      detector.detect('• Working (3s • esc to interrupt)')
      detector.reset()
      // After reset, detect with different content to avoid unchanged count from '' === ''
      const result = detector.detect('fresh output after reset')
      expect(result.primary).toBe('idle')
      expect(result.unchangedCount).toBe(0)
    })
  })

  describe('getCliType and getPatternProvider', () => {
    it('should return codex cli type', () => {
      expect(detector.getCliType()).toBe('codex')
    })

    it('should return pattern provider', () => {
      const provider = detector.getPatternProvider()
      expect(provider.cliType).toBe('codex')
    })
  })
})
