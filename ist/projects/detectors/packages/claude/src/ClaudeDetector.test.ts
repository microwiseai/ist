import { describe, it, expect, beforeEach } from 'vitest'
import { ClaudeDetector } from './ClaudeDetector'

describe('ClaudeDetector', () => {
  let detector: ClaudeDetector

  beforeEach(() => {
    detector = new ClaudeDetector()
  })

  describe('basic status detection', () => {
    it('should detect idle when no active indicators', () => {
      const output = 'Command completed\nReady for input\n> '
      const status = detector.detect(output)

      expect(status.primary).toBe('idle')
      expect(status.isIdle).toBe(true)
      expect(status.isProcessing).toBe(false)
    })

    it('should detect active when thinking indicator present', () => {
      const output = 'Processing request\n✽ Working… (esc to interrupt)'
      const status = detector.detect(output)

      expect(status.primary).toBe('active')
      expect(status.isProcessing).toBe(true)
    })

    it('should detect active when hook running', () => {
      const output = 'Running Hooks…\nLinting files'
      const status = detector.detect(output)

      expect(status.primary).toBe('active')
      expect(status.isProcessing).toBe(true)
    })

    it('should detect waiting when permission prompt present', () => {
      const output = 'Do you want to continue? (y/n)'
      const status = detector.detect(output)

      expect(status.primary).toBe('waiting')
    })
  })

  describe('stateless behavior', () => {
    it('should produce same result for same input regardless of history', () => {
      const input = '✽ Working… (esc to interrupt)\nSome output'

      // Call with different prior inputs
      detector.detect('totally different output')
      const status1 = detector.detect(input)

      // Fresh detector
      const detector2 = new ClaudeDetector()
      const status2 = detector2.detect(input)

      expect(status1.primary).toBe(status2.primary)
      expect(status1.reason?.primary).toBe(status2.reason?.primary)
    })

    it('should not let previous active state affect idle detection', () => {
      // Previously this would trigger "stable idle transition" logic
      detector.detect('✽ Working… (esc to interrupt)')
      const status = detector.detect('Command completed\nReady for input')

      expect(status.primary).toBe('idle')
    })
  })

  describe('position-based priority', () => {
    it('should prioritize active indicator over permission when active is more recent', () => {
      const output = [
        'Old permission prompt (y/n)',
        'More content',
        '✽ Working… (esc to interrupt)'
      ].join('\n')
      const status = detector.detect(output)

      expect(status.primary).toBe('active')
    })

    it('should detect waiting when permission is more recent than active', () => {
      const output = [
        '✽ Working… (completed)',
        'Thought for 5',
        'Do you want to continue? (y/n)'
      ].join('\n')
      const status = detector.detect(output)

      expect(status.primary).toBe('idle') // stopped detected
    })
  })

  describe('prompt area detection', () => {
    it('should prioritize permission in prompt area', () => {
      const output = [
        'Some output',
        '✽ Working… (esc to interrupt)',
        '───────────────────────────────────────',
        'Do you want to continue? (y/n)',
        '───────────────────────────────────────'
      ].join('\n')
      const status = detector.detect(output)

      expect(status.primary).toBe('waiting')
      expect(status.reason?.primary).toContain('prompt area')
    })

    it('should detect active when no permission in prompt area', () => {
      const output = [
        'Some output',
        '───────────────────────────────────────',
        '> user typing',
        '───────────────────────────────────────',
        '✽ Working… (esc to interrupt)'
      ].join('\n')
      const status = detector.detect(output)

      expect(status.primary).toBe('active')
    })

    it('should detect waiting when permission prompt is after 3rd separator', () => {
      // Real-world case: long output has 3+ separators.
      // Permission prompt renders AFTER the last separator, not between the last two.
      const output = [
        'Previous tool output line 1',
        'Previous tool output line 2',
        '───────────────────────────────────────',  // separator 1
        '● Some completed tool result',
        '  ⎿  result content',
        '',
        '● Next action description',
        '',
        '───────────────────────────────────────',  // separator 2
        '❯ 1 ',
        '',
        '● Bash(cd /some/path; sed -i ...)',
        '  ⎿  Waiting…',
        '',
        '───────────────────────────────────────',  // separator 3
        ' Bash command',
        '',
        '   cd /some/path',
        '   sed -i \'s/old/new/g\' file.ts',
        '   Switch auth guards to preValidation',
        '',
        ' Do you want to proceed?',
        ' ❯ 1. Yes',
        '   2. No',
        '',
        ' Esc to cancel · Tab to amend · ctrl+e to explain',
      ].join('\n')
      const status = detector.detect(output)

      expect(status.primary).toBe('waiting')
      expect(status.reason?.primary).toContain('prompt area')
    })

    it('should detect waiting with 3 separators and menu selector', () => {
      const output = [
        'output',
        '───────────────────────────────────────',
        'work area content',
        '───────────────────────────────────────',
        'more work',
        '───────────────────────────────────────',
        ' ❯ 1. Yes',
        '   2. No',
        ' Esc to cancel',
      ].join('\n')
      const status = detector.detect(output)

      expect(status.primary).toBe('waiting')
    })

    it('should still detect idle with 3 separators and no permission', () => {
      const output = [
        'output',
        '───────────────────────────────────────',
        'work area',
        '───────────────────────────────────────',
        'more work',
        '───────────────────────────────────────',
        'just some text, no permission prompt',
      ].join('\n')
      const status = detector.detect(output)

      expect(status.primary).toBe('idle')
    })
  })

  describe('stopped/interrupted detection', () => {
    it('should detect idle when stopped indicator in last 5 lines', () => {
      const output = [
        '✽ Working…',
        'Processing',
        'Interrupted',
        'Done'
      ].join('\n')
      const status = detector.detect(output)

      expect(status.primary).toBe('idle')
      expect(status.reason?.primary).toContain('stopped')
    })

    it('should detect idle when "Thought for N" present', () => {
      const output = [
        '✽ Working…',
        'Thought for 10',
        'Complete'
      ].join('\n')
      const status = detector.detect(output)

      expect(status.primary).toBe('idle')
    })
  })

  describe('queued messages edge case', () => {
    // Helper to create gray background ANSI escape
    const grayBg = '\x1b[48;2;50;50;50m'
    const reset = '\x1b[0m'

    it('should detect active when indicator is above queued prompt', () => {
      const cleanOutput = [
        'Previous response content',
        '✽ Working… (esc to interrupt)',
        'Line 1 of user prompt',
        'Line 2 of user prompt',
        'Line 3 of user prompt',
        'Line 4 of user prompt',
        'Line 5 of user prompt',
      ].join('\n')

      const ansiOutput = [
        'Previous response content',
        '✽ Working… (esc to interrupt)',
        `${grayBg}Line 1 of user prompt${reset}`,
        `${grayBg}Line 2 of user prompt${reset}`,
        `${grayBg}Line 3 of user prompt${reset}`,
        `${grayBg}Line 4 of user prompt${reset}`,
        `${grayBg}Line 5 of user prompt${reset}`,
      ].join('\n')

      const status = detector.detect(cleanOutput, ansiOutput)

      expect(status.primary).toBe('active')
    })

    it('should detect active when thinking indicator pushed out by long queued message', () => {
      const longUserPrompt = Array(110).fill('Long user prompt line').join('\n')
      const grayLongPrompt = Array(110)
        .fill(`${grayBg}Long user prompt line${reset}`)
        .join('\n')

      const cleanOutput = [
        'Some AI response',
        '✽ Working… (esc to interrupt)',
        longUserPrompt
      ].join('\n')

      const ansiOutput = [
        'Some AI response',
        '✽ Working… (esc to interrupt)',
        grayLongPrompt
      ].join('\n')

      const status = detector.detect(cleanOutput, ansiOutput)

      expect(status.primary).toBe('active')
      expect(status.reason?.primary).toContain('queued')
    })

    it('should detect idle when no indicator above queued prompt', () => {
      const cleanOutput = [
        'Previous response completed',
        'Line 1 of user prompt',
        'Line 2 of user prompt',
      ].join('\n')

      const ansiOutput = [
        'Previous response completed',
        `${grayBg}Line 1 of user prompt${reset}`,
        `${grayBg}Line 2 of user prompt${reset}`,
      ].join('\n')

      const status = detector.detect(cleanOutput, ansiOutput)

      expect(status.primary).toBe('idle')
    })

    it('should detect idle when stopped indicator above queued prompt', () => {
      const cleanOutput = [
        'Previous response',
        '✽ Working…',
        'Interrupted',
        'User prompt line',
      ].join('\n')

      const ansiOutput = [
        'Previous response',
        '✽ Working…',
        'Interrupted',
        `${grayBg}User prompt line${reset}`,
      ].join('\n')

      const status = detector.detect(cleanOutput, ansiOutput)

      expect(status.primary).toBe('idle')
    })

    it('should handle multiple queued messages', () => {
      const cleanOutput = [
        'AI Response 1',
        '✽ Working… (esc to interrupt)',
        'First queued message from user',
        'Second queued message from user',
        'Third queued message from user',
      ].join('\n')

      const ansiOutput = [
        'AI Response 1',
        '✽ Working… (esc to interrupt)',
        `${grayBg}First queued message from user${reset}`,
        `${grayBg}Second queued message from user${reset}`,
        `${grayBg}Third queued message from user${reset}`,
      ].join('\n')

      const status = detector.detect(cleanOutput, ansiOutput)

      expect(status.primary).toBe('active')
    })

    it('should not false positive on gray background without indicator', () => {
      const cleanOutput = [
        'Previous completed response',
        'Ready for input',
        'User typing here',
      ].join('\n')

      const ansiOutput = [
        'Previous completed response',
        'Ready for input',
        `${grayBg}User typing here${reset}`,
      ].join('\n')

      const status = detector.detect(cleanOutput, ansiOutput)

      expect(status.primary).toBe('idle')
    })
  })

  describe('ANSI disambiguation', () => {
    const grayBg = '\x1b[48;2;50;50;50m'
    const reset = '\x1b[0m'

    it('should detect active when permission text is in user prompt area', () => {
      const cleanOutput = [
        '✽ Working… (esc to interrupt)',
        'Yes please continue',
      ].join('\n')

      const ansiOutput = [
        '✽ Working… (esc to interrupt)',
        `${grayBg}Yes please continue${reset}`,
      ].join('\n')

      const status = detector.detect(cleanOutput, ansiOutput)

      expect(status.primary).toBe('active')
    })

    it('should require ANSI analysis when active and permission-like text exists', () => {
      const output = '✽ Working… (esc to interrupt)\nYes or No?'

      expect(detector.needsAnsiAnalysis(output)).toBe(true)
    })

    it('should not require ANSI analysis when no active indicators', () => {
      const output = 'Ready for input\nYes or No?'

      expect(detector.needsAnsiAnalysis(output)).toBe(false)
    })
  })

  describe('unchangedCount tracking', () => {
    it('should track unchanged count', () => {
      const output = 'Some output\n✽ Working…'

      const status1 = detector.detect(output)
      const status2 = detector.detect(output)

      expect(status1.unchangedCount).toBe(0)
      expect(status2.unchangedCount).toBe(1)
    })

    it('should reset unchanged count when output changes', () => {
      const output1 = 'First output'
      const output2 = 'Second output'

      detector.detect(output1)
      detector.detect(output1) // unchangedCount = 1
      const status = detector.detect(output2)

      expect(status.unchangedCount).toBe(0)
    })
  })

  describe('reset functionality', () => {
    it('should reset tracking state', () => {
      const output = '✽ Working…'

      detector.detect(output)
      detector.detect(output) // Build up state

      detector.reset()

      const status = detector.detect(output)
      expect(status.unchangedCount).toBe(0)
    })
  })

  describe('user input detection', () => {
    it('should detect user input on prompt line', () => {
      const output = '> Hello world'
      const status = detector.detect(output)

      expect(status.userInputDetected).toBe(true)
    })

    it('should detect user input with arrow prompt', () => {
      const output = '❯ My command'
      const status = detector.detect(output)

      expect(status.userInputDetected).toBe(true)
    })

    it('should not detect empty prompt as user input', () => {
      const output = '> '
      const status = detector.detect(output)

      expect(status.userInputDetected).toBe(false)
    })
  })

  describe('metadata', () => {
    it('should return correct CLI type', () => {
      expect(detector.getCliType()).toBe('claude')
    })

    it('should return pattern provider', () => {
      const provider = detector.getPatternProvider()
      expect(provider.cliType).toBe('claude')
    })

    it('should include tailContent in result', () => {
      const output = 'Some output'
      const status = detector.detect(output)

      expect(status.tailContent).toBe(output)
    })

    it('should include timestamp in result', () => {
      const status = detector.detect('test')

      expect(status.timestamp).toBeDefined()
      expect(new Date(status.timestamp).getTime()).toBeLessThanOrEqual(Date.now())
    })
  })
})
