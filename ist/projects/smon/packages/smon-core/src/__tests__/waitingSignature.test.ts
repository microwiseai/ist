import { describe, it, expect } from 'vitest'
import { normalizeWaitingSignature } from '../monitor.js'
import { hashScreen } from '../stall.js'

/**
 * Problem 1 — repeated "Waiting for Ns: ..." spam.
 *
 * The safety-net alert is deduped by a *content signature* of the pending
 * prompt. The signature must be STABLE across the churn that changes every poll
 * (spinner frames, elapsed-time / token counters, trailing whitespace) and only
 * change when the real prompt text changes — otherwise the manager gets spammed.
 *
 * These tests pin that behaviour on the pure normalizer that feeds the hash.
 */
describe('normalizeWaitingSignature', () => {
  const sig = (s: string) => hashScreen(normalizeWaitingSignature(s))

  it('is stable across spinner frame changes', () => {
    const a = '⠋ Working on it\nDo you want to proceed?\n❯ 1. Yes\n  2. No'
    const b = '⠙ Working on it\nDo you want to proceed?\n❯ 1. Yes\n  2. No'
    expect(sig(a)).toBe(sig(b))
  })

  it('is stable across elapsed-time / token counter ticks', () => {
    const a = 'Running (45s · ↑ 1.2k tokens · esc to interrupt)\nBash(make build)\n❯ 1. Yes'
    const b = 'Running (312s · ↑ 8.7k tokens · esc to interrupt)\nBash(make build)\n❯ 1. Yes'
    expect(sig(a)).toBe(sig(b))
  })

  it('is stable across trailing whitespace and blank lines', () => {
    const a = 'Do you want to proceed?\n❯ 1. Yes\n  2. No'
    const b = 'Do you want to proceed?   \n\n\n❯ 1. Yes\n  2. No   \n'
    expect(sig(a)).toBe(sig(b))
  })

  it('CHANGES when the actual prompt content changes', () => {
    const a = '⠋ Bash(make build)\nDo you want to proceed?\n❯ 1. Yes'
    const b = '⠋ Bash(rm -rf node_modules)\nDo you want to proceed?\n❯ 1. Yes'
    expect(sig(a)).not.toBe(sig(b))
  })

  it('strips leading spinner/bullet glyphs but keeps the text', () => {
    expect(normalizeWaitingSignature('● Bash(git push)')).toContain('Bash(git push)')
  })
})
