import { describe, it, expect } from 'vitest'
import { buildScreenSnippet } from '../approver.js'

/**
 * Problem 2 — the "Unparseable/unknown permission prompt" escalation now embeds
 * ~10 lines of the actual pane so the manager can judge it straight from the
 * notification. The snippet stays bounded: total line cap + per-line width cap
 * so the message never blows up.
 */
describe('buildScreenSnippet', () => {
  it('includes the guidance to view the full prompt', () => {
    const out = buildScreenSnippet('a\nb\nc', 'worker-1', 10)
    expect(out).toContain("ilogsession screen worker-1")
  })

  it('keeps the last N meaningful (non-blank) lines', () => {
    const screen = Array.from({ length: 30 }, (_, i) => `line-${i}`).join('\n')
    const out = buildScreenSnippet(screen, 'w', 10)
    expect(out).toContain('line-29')
    expect(out).toContain('line-20')
    expect(out).not.toContain('line-19')
  })

  it('caps the snippet body at the requested line count (10)', () => {
    const screen = Array.from({ length: 40 }, (_, i) => `L${i}`).join('\n')
    const out = buildScreenSnippet(screen, 'w', 10)
    const bodyLines = out
      .split('\n')
      .filter((l) => /^L\d+$/.test(l))
    expect(bodyLines).toHaveLength(10)
  })

  it('drops blank lines before counting', () => {
    const screen = 'keep1\n\n\nkeep2\n   \nkeep3'
    const out = buildScreenSnippet(screen, 'w', 10)
    expect(out).toContain('keep1')
    expect(out).toContain('keep2')
    expect(out).toContain('keep3')
  })

  it('truncates over-long lines to 120 chars with an ellipsis', () => {
    const long = 'x'.repeat(300)
    const out = buildScreenSnippet(long, 'w', 10)
    const bodyLine = out.split('\n').find((l) => l.startsWith('x'))!
    expect(bodyLine.length).toBe(120)
    expect(bodyLine.endsWith('…')).toBe(true)
  })

  it('handles an empty screen gracefully', () => {
    const out = buildScreenSnippet('   \n\n', 'w', 10)
    expect(out).toContain('(screen empty)')
  })
})
