/**
 * Tmux utilities tests
 *
 * Note: These tests focus on ANSI stripping logic and type validation.
 * Actual tmux commands are not tested as they require system dependencies.
 */

import { describe, it, expect, vi } from 'vitest'

// ANSI regex used in tmux.ts (duplicated for testing)
const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g

describe('ANSI Stripping', () => {
  it('should strip basic color codes', () => {
    const input = '\x1b[32mGreen text\x1b[0m'
    const stripped = input.replace(ANSI_REGEX, '')
    expect(stripped).toBe('Green text')
  })

  it('should strip multiple color codes', () => {
    const input = '\x1b[31mRed\x1b[0m and \x1b[34mBlue\x1b[0m'
    const stripped = input.replace(ANSI_REGEX, '')
    expect(stripped).toBe('Red and Blue')
  })

  it('should strip bold and underline codes', () => {
    const input = '\x1b[1mBold\x1b[0m and \x1b[4mUnderline\x1b[0m'
    const stripped = input.replace(ANSI_REGEX, '')
    expect(stripped).toBe('Bold and Underline')
  })

  it('should strip cursor movement codes', () => {
    const input = '\x1b[2J\x1b[HHello World'
    const stripped = input.replace(ANSI_REGEX, '')
    expect(stripped).toBe('Hello World')
  })

  it('should strip 256-color codes', () => {
    const input = '\x1b[38;5;208mOrange\x1b[0m'
    const stripped = input.replace(ANSI_REGEX, '')
    expect(stripped).toBe('Orange')
  })

  it('should strip RGB/truecolor codes', () => {
    const input = '\x1b[38;2;255;128;0mOrange RGB\x1b[0m'
    const stripped = input.replace(ANSI_REGEX, '')
    expect(stripped).toBe('Orange RGB')
  })

  it('should handle text without ANSI codes', () => {
    const input = 'Plain text without codes'
    const stripped = input.replace(ANSI_REGEX, '')
    expect(stripped).toBe('Plain text without codes')
  })

  it('should handle empty string', () => {
    const stripped = ''.replace(ANSI_REGEX, '')
    expect(stripped).toBe('')
  })

  it('should strip complex terminal output', () => {
    const input = `\x1b[32m>\x1b[0m \x1b[1mTask running...\x1b[0m
\x1b[33mWarning:\x1b[0m Something happened
\x1b[31mError:\x1b[0m Something failed`

    const stripped = input.replace(ANSI_REGEX, '')
    expect(stripped).toBe(`> Task running...
Warning: Something happened
Error: Something failed`)
  })
})

describe('CaptureResult Interface', () => {
  it('should correctly count lines', () => {
    const content = 'Line 1\nLine 2\nLine 3'
    const lineCount = content.split('\n').length

    expect(lineCount).toBe(3)
  })

  it('should handle single line', () => {
    const content = 'Single line'
    const lineCount = content.split('\n').length

    expect(lineCount).toBe(1)
  })

  it('should handle empty content', () => {
    const content = ''
    const lineCount = content.split('\n').length

    // Empty string split results in [''], length 1
    expect(lineCount).toBe(1)
  })

  it('should handle trailing newlines after trimEnd', () => {
    const content = 'Line 1\nLine 2\n\n\n'
    const trimmed = content.trimEnd()
    const lineCount = trimmed.split('\n').length

    expect(trimmed).toBe('Line 1\nLine 2')
    expect(lineCount).toBe(2)
  })
})

describe('Session Name Parsing', () => {
  // Testing the display name extraction logic used across modules
  const SESSION_PREFIX = 'ist--'

  it('should extract display name from prefixed session', () => {
    const fullName = 'ist--my-session'
    const displayName = fullName.replace(SESSION_PREFIX, '')

    expect(displayName).toBe('my-session')
  })

  it('should handle session without prefix', () => {
    const fullName = 'regular-session'
    const displayName = fullName.replace(SESSION_PREFIX, '')

    expect(displayName).toBe('regular-session')
  })

  it('should detect CLI type from session name', () => {
    const detectCliType = (name: string) =>
      name.includes('cursor') ? 'cursor' : 'claude'

    expect(detectCliType('my-cursor-session')).toBe('cursor')
    expect(detectCliType('my-claude-session')).toBe('claude')
    expect(detectCliType('my-session')).toBe('claude')
  })
})

describe('Adaptive Polling Logic', () => {
  const POLL_INTERVAL = 500
  const MAX_IDLE_INTERVAL = 5000
  const IDLE_BACKOFF_THRESHOLD = 10

  function calculateEffectiveInterval(unchangedCount: number): number {
    const idleMultiplier = Math.min(
      unchangedCount / IDLE_BACKOFF_THRESHOLD,
      (MAX_IDLE_INTERVAL / POLL_INTERVAL) - 1
    )
    return POLL_INTERVAL * (1 + idleMultiplier)
  }

  it('should return base interval when content is changing', () => {
    expect(calculateEffectiveInterval(0)).toBe(500)
  })

  it('should gradually increase interval for idle sessions', () => {
    expect(calculateEffectiveInterval(5)).toBe(750)   // 500 * (1 + 0.5)
    expect(calculateEffectiveInterval(10)).toBe(1000) // 500 * (1 + 1)
  })

  it('should cap at max interval', () => {
    expect(calculateEffectiveInterval(100)).toBe(5000)
    expect(calculateEffectiveInterval(1000)).toBe(5000)
  })
})
