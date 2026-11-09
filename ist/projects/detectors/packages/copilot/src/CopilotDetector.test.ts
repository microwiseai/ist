import { describe, it, expect, beforeEach } from 'vitest'
import { CopilotDetector } from './CopilotDetector'

describe('CopilotDetector', () => {
  let detector: CopilotDetector

  beforeEach(() => {
    detector = new CopilotDetector()
  })

  describe('basic status detection', () => {
    it('should detect idle when no active indicators', () => {
      const output = 'Command completed\nGitHub Copilot CLI ready.'
      const status = detector.detect(output)
      expect(status.primary).toBe('idle')
      expect(status.isIdle).toBe(true)
    })

    it('should detect active when "Esc to cancel" present', () => {
      const output = 'Processing request\nEsc to cancel'
      const status = detector.detect(output)
      expect(status.primary).toBe('active')
      expect(status.isProcessing).toBe(true)
    })

    it('should detect active when "Thinking" present', () => {
      const output = 'Thinking...\nEsc to stop'
      const status = detector.detect(output)
      expect(status.primary).toBe('active')
    })

    it('should detect waiting when "Allow once" approval box present', () => {
      const output = 'Execute shell command\n> Allow once\n  Always allow\n  Deny'
      const status = detector.detect(output)
      expect(status.primary).toBe('waiting')
    })

    it('should detect waiting when legacy "Do you want" present', () => {
      const output = '│ Do you want to run this command?'
      const status = detector.detect(output)
      expect(status.primary).toBe('waiting')
    })

    it('should detect waiting when "Confirm with Y Enter" present', () => {
      const output = 'Confirm with Y Enter'
      const status = detector.detect(output)
      expect(status.primary).toBe('waiting')
    })
  })

  describe('position-based priority', () => {
    it('should prioritize active over permission when active is more recent', () => {
      const output = ['Old Allow once', 'More content', 'Esc to cancel'].join('\n')
      const status = detector.detect(output)
      expect(status.primary).toBe('active')
    })

    it('should detect waiting when permission is more recent', () => {
      const output = ['Esc to cancel', 'More content', 'Execute shell command', 'Allow once'].join('\n')
      const status = detector.detect(output)
      expect(status.primary).toBe('waiting')
    })
  })

  describe('stale indicator detection', () => {
    it('should detect active when indicator in both tmux and raw log', () => {
      const tmuxOutput = 'Some output\nEsc to cancel'
      const rawLogTail = 'Some output\nEsc to cancel'
      const status = detector.detect(tmuxOutput, undefined, rawLogTail)
      expect(status.primary).toBe('active')
    })
  })

  describe('caching and metadata', () => {
    it('should return correct CLI type', () => {
      expect(detector.getCliType()).toBe('copilot')
    })

    it('should cache result for unchanged output', () => {
      const output = 'Some output'
      detector.detect(output)
      const status2 = detector.detect(output)
      expect(status2.unchangedCount).toBe(1)
    })

    it('should reset correctly', () => {
      detector.detect('output1')
      detector.detect('output1')
      detector.reset()
      const status = detector.detect('output1')
      expect(status.unchangedCount).toBe(0)
    })
  })
})
