import { describe, it, expect } from 'vitest'
import { ClaudeDetector } from './ClaudeDetector.js'
import { readFileSync } from 'fs'
import { join } from 'path'

/**
 * Regression tests for the Step 1 false-active fix.
 *
 * HISTORY: the rc shipped a distance-based recency guard (ACTIVE_RECENCY_LINES = 12)
 * — an empirical magic number. It has been REPLACED by the structural DONE-indicator
 * model: the bottom-most spinner-form line reflects the current state.
 *   - LIVE spinner ("✻ Vibing… (16s · …)")  -> turn in progress -> active
 *   - DONE summary ("✻ Analyzed for 1m 46s") -> turn complete   -> idle (gates the
 *     stale-tolerant last-10 / last-20 active fallbacks)
 *
 * The VERDICTS below are unchanged from the recency-guard era; only the mechanism
 * (and the reason strings) changed. A stale LIVE spinner lingering in scrollback no
 * longer forces 'active' because the real terminal replaces it with a DONE summary
 * at turn end — that summary is the bottom-most spinner-form line.
 */
describe('Step 1 false-active fix - stale scrollback spinner must not force active', () => {
  const detector = new ClaudeDetector()
  const fixDir = join(__dirname, '__fixtures__')

  it('idle footer + stale live spinner in scrollback, done-summary at bottom => idle', () => {
    // stale-spinner-idle-footer.txt: "· Germinating…" lingers high in scrollback,
    // but the bottom-most spinner-form line is "✻ Analyzed for 1m 46s" (done).
    const content = readFileSync(join(fixDir, 'stale-spinner-idle-footer.txt'), 'utf-8')
    const result = detector.detect(content)
    // BEFORE fix: 'active' (honored the stale "· Germinating…" anywhere in window)
    // AFTER fix:  'idle'   (bottom-most spinner-form line is a done summary)
    expect(result.primary).toBe('idle')
    expect(result.reason?.primary).toContain('turn complete')
  })

  it('genuine: live spinner directly above the input box => active (no false-negative)', () => {
    const lines: string[] = []
    for (let i = 0; i < 90; i++) lines.push(`line ${i}: conversation`)
    lines.push('✻ Vibing… (16s · ↓ 915 tokens)')
    lines.push('')
    lines.push('─'.repeat(76))
    lines.push('❯ ')
    lines.push('─'.repeat(76))
    lines.push('  ⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt')
    const result = detector.detect(lines.join('\n'))
    expect(result.primary).toBe('active')
    expect(result.reason?.primary).toContain('live spinner')
  })

  it('genuine survives trailing blank padding (server path) - position independent', () => {
    // server capture path keeps trailing blanks; the live spinner is far from the raw
    // window end but is still the bottom-most spinner-form line -> active.
    const lines: string[] = []
    for (let i = 0; i < 80; i++) lines.push(`line ${i}: conversation`)
    lines.push('✽ Percolating… (1m 56s · ↑ 7.5k tokens)')
    lines.push('')
    lines.push('─'.repeat(76))
    lines.push('❯ ')
    lines.push('─'.repeat(76))
    lines.push('  ⏵⏵ accept edits on · esc to interrupt')
    for (let i = 0; i < 10; i++) lines.push('') // trailing blank padding
    const result = detector.detect(lines.join('\n'))
    expect(result.primary).toBe('active')
  })

  it('stale live spinner near the end but done-summary is the lowest spinner line => idle', () => {
    // Previously exercised the rawLogTail cross-check for a "Step-1-band" stale
    // spinner. Under the DONE-indicator model the rawLog is unnecessary: the done
    // summary below the stale spinner is the bottom-most spinner-form line.
    const lines: string[] = []
    for (let i = 0; i < 85; i++) lines.push(`line ${i}: conversation`)
    lines.push('· Germinating… (1m 46s · ↓ 7.0k tokens)') // stale live spinner
    for (let i = 0; i < 5; i++) lines.push(`  result line ${i}`)
    lines.push('✻ Germinated for 1m 46s') // done summary = current state
    lines.push('─'.repeat(76))
    lines.push('❯ ')
    lines.push('─'.repeat(76))
    lines.push('  ⏵⏵ accept edits on (shift+tab to cycle)        ← for agents')
    const result = detector.detect(lines.join('\n'))
    expect(result.primary).toBe('idle')
  })
})
