/**
 * Tests for ANSI/OSC terminal title sequences
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  setTerminalTabTitle,
  setTerminalTitle,
  resetTerminalTabTitle,
} from './ansi'

/**
 * Run `fn` with process.stdout.isTTY forced to `isTty`, capturing any
 * bytes written to stdout. Restores the original descriptors afterwards.
 */
function withStdout(isTty: boolean, fn: () => void): string[] {
  const writes: string[] = []
  const origWrite = process.stdout.write
  const origDesc = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')

  Object.defineProperty(process.stdout, 'isTTY', {
    configurable: true,
    value: isTty,
  })
  ;(process.stdout as unknown as { write: (chunk: unknown) => boolean }).write = (
    chunk: unknown,
  ) => {
    writes.push(String(chunk))
    return true
  }

  try {
    fn()
  } finally {
    process.stdout.write = origWrite
    if (origDesc) {
      Object.defineProperty(process.stdout, 'isTTY', origDesc)
    } else {
      Object.defineProperty(process.stdout, 'isTTY', {
        configurable: true,
        value: undefined,
      })
    }
  }
  return writes
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('resetTerminalTabTitle', () => {
  it('emits an empty OSC 0 sequence (ESC ] 0 ; BEL) on a TTY', () => {
    let result = false
    const writes = withStdout(true, () => {
      result = resetTerminalTabTitle()
    })

    expect(result).toBe(true)
    expect(writes).toHaveLength(1)
    // Empty title: no session name between the OSC 0 introducer and BEL.
    expect(writes[0]).toBe('\x1b]0;\x07')
    // Guard against regressions that would leave a stale title behind.
    expect(writes[0]).not.toMatch(/\x1b\]0;.+\x07/)
  })

  it('is a no-op (writes nothing, returns false) when not a TTY', () => {
    let result = true
    const writes = withStdout(false, () => {
      result = resetTerminalTabTitle()
    })

    expect(result).toBe(false)
    expect(writes).toHaveLength(0)
  })

  it('clears a title previously set by setTerminalTabTitle', () => {
    const writes = withStdout(true, () => {
      setTerminalTabTitle('✽T-RESET')
      resetTerminalTabTitle()
    })

    expect(writes).toHaveLength(2)
    expect(writes[0]).toBe('\x1b]0;✽T-RESET\x07')
    expect(writes[1]).toBe('\x1b]0;\x07')
  })
})

describe('setTerminalTabTitle / setTerminalTitle (baseline)', () => {
  it('setTerminalTabTitle writes OSC 0 with the given title', () => {
    const writes = withStdout(true, () => {
      setTerminalTabTitle('hello')
    })
    expect(writes[0]).toBe('\x1b]0;hello\x07')
  })

  it('setTerminalTitle writes OSC 2 with the given title', () => {
    const writes = withStdout(true, () => {
      setTerminalTitle('hello')
    })
    expect(writes[0]).toBe('\x1b]2;hello\x07')
  })
})
