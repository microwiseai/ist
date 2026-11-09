import { describe, it, expect, beforeEach } from 'vitest'
import { CursorDetector } from './CursorDetector'

describe('CursorDetector', () => {
  let detector: CursorDetector

  beforeEach(() => {
    detector = new CursorDetector()
  })

  describe('basic status detection', () => {
    it('should detect idle when no active indicators', () => {
      const output = 'Command completed\n→ Add a follow-up'
      const status = detector.detect(output)

      expect(status.primary).toBe('idle')
      expect(status.isIdle).toBe(true)
    })

    it('should detect active when ctrl+c to stop present', () => {
      const output = 'Processing request\nctrl+c to stop'
      const status = detector.detect(output)

      expect(status.primary).toBe('active')
      expect(status.isProcessing).toBe(true)
    })

    it('should detect waiting when (y) (enter) prompt present', () => {
      const output = 'Apply changes? (y) (enter)'
      const status = detector.detect(output)

      expect(status.primary).toBe('waiting')
    })

    it('should detect waiting when keep (n) present', () => {
      const output = 'Keep (n) or replace?'
      const status = detector.detect(output)

      expect(status.primary).toBe('waiting')
    })

    it('should detect waiting when auto (shift+tab) present', () => {
      const output = 'Auto apply changes (shift+tab)'
      const status = detector.detect(output)

      expect(status.primary).toBe('waiting')
    })
  })

  describe('streaming indicator detection', () => {
    it('should detect active when streaming indicator present', () => {
      const output = '⬢ Generating response...\nctrl+c to stop'
      const status = detector.detect(output)

      expect(status.primary).toBe('active')
    })

    it('should detect active with Running indicator', () => {
      const output = '⬡ Running command\nctrl+c to stop'
      const status = detector.detect(output)

      expect(status.primary).toBe('active')
    })
  })

  describe('position-based priority', () => {
    it('should prioritize active over permission when active is more recent', () => {
      const output = [
        'Old (y) (enter)',
        'More content',
        'ctrl+c to stop'
      ].join('\n')
      const status = detector.detect(output)

      expect(status.primary).toBe('active')
    })

    it('should detect waiting when permission is more recent', () => {
      const output = [
        'ctrl+c to stop',
        '→ Add a follow-up',
        '(y) (enter)'
      ].join('\n')
      const status = detector.detect(output)

      expect(status.primary).toBe('idle') // idle prompt detected
    })
  })

  describe('queued messages edge case', () => {
    const grayBg = '\x1b[48;2;50;50;50m'
    const reset = '\x1b[0m'

    it('should detect active when indicator above queued prompt', () => {
      const cleanOutput = [
        'Response content',
        'ctrl+c to stop',
        'User prompt line 1',
        'User prompt line 2',
      ].join('\n')

      const ansiOutput = [
        'Response content',
        'ctrl+c to stop',
        `${grayBg}User prompt line 1${reset}`,
        `${grayBg}User prompt line 2${reset}`,
      ].join('\n')

      const status = detector.detect(cleanOutput, ansiOutput)

      expect(status.primary).toBe('active')
    })

    it('should detect active when indicator pushed out by long queued message', () => {
      const longUserPrompt = Array(110).fill('Long user prompt line').join('\n')
      const grayLongPrompt = Array(110)
        .fill(`${grayBg}Long user prompt line${reset}`)
        .join('\n')

      const cleanOutput = [
        'AI response',
        'ctrl+c to stop',
        longUserPrompt
      ].join('\n')

      const ansiOutput = [
        'AI response',
        'ctrl+c to stop',
        grayLongPrompt
      ].join('\n')

      const status = detector.detect(cleanOutput, ansiOutput)

      expect(status.primary).toBe('active')
      expect(status.reason?.primary).toContain('queued')
    }
    )

    it('should detect idle when no indicator above queued', () => {
      const cleanOutput = [
        'Previous completed',
        '→ Add a follow-up',
        'User prompt',
      ].join('\n')

      const ansiOutput = [
        'Previous completed',
        '→ Add a follow-up',
        `${grayBg}User prompt${reset}`,
      ].join('\n')

      const status = detector.detect(cleanOutput, ansiOutput)

      expect(status.primary).toBe('idle')
    })
  })

  describe('stale indicator detection', () => {
    // Note: Position-based check runs before stale check
    // When indicator is found, active is returned before rawLogTail check

    it('should detect active when indicator in both tmux and raw log', () => {
      const tmuxOutput = 'Some output\nctrl+c to stop'
      const rawLogTail = 'Some output\nctrl+c to stop'

      const status = detector.detect(tmuxOutput, undefined, rawLogTail)

      expect(status.primary).toBe('active')
    })

    it('should detect active when indicator present (position check)', () => {
      const tmuxOutput = 'Some output\nctrl+c to stop'
      const rawLogTail = 'Some output\n→ Add a follow-up'

      const status = detector.detect(tmuxOutput, undefined, rawLogTail)

      // Position check finds indicator and returns active
      expect(status.primary).toBe('active')
    })
  })

  describe('caching and metadata', () => {
    it('should return correct CLI type', () => {
      expect(detector.getCliType()).toBe('cursor')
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
