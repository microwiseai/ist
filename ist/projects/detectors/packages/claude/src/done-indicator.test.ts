import { describe, it, expect } from 'vitest'
import { ClaudeDetector } from './ClaudeDetector.js'
import { ClaudePatterns } from './ClaudePatterns.js'
import { readFileSync } from 'fs'
import { join } from 'path'

/**
 * DONE-indicator detection model (replaces the rc distance-12 recency guard).
 *
 * Claude Code renders exactly one spinner line above the input box. While a turn
 * runs it is a LIVE spinner ("✻ Effecting… (2m 34s · ↓ …)"); when the turn ends
 * it is replaced IN PLACE by a past-tense DONE summary ("✻ Cooked for 29s") with
 * NO ellipsis. Therefore the bottom-most spinner-form line reflects the current
 * state — position is irrelevant (queued messages can push it up). Stale LIVE
 * spinners lingering higher in tmux scrollback must NOT force 'active'.
 *
 * Verified against 13 frozen real captures (footer↔spinner 100% consistent).
 */
describe('DONE-indicator model — real frozen captures', () => {
  const fixDir = join(__dirname, '__fixtures__')
  const read = (name: string) => readFileSync(join(fixDir, name), 'utf-8')

  describe('IDLE (false-active repro): stale "회신 대기 중…" in scrollback, bottom spinner is "✻ Cooked for 29s"', () => {
    // snapshot-mgr_2026-06-01T22-44-00 (server capture)
    const stripped = read('idle-false-active-repro.stripped.txt')
    const ansi = read('idle-false-active-repro.ansi.txt')

    it('MUST detect idle from stripped content alone', () => {
      const detector = new ClaudeDetector()
      const result = detector.detect(stripped)
      expect(result.primary).toBe('idle')
    })

    it('MUST detect idle from stripped + ansi content', () => {
      const detector = new ClaudeDetector()
      const result = detector.detect(stripped, ansi)
      expect(result.primary).toBe('idle')
    })

    it('the bottom-most spinner-form line is classified as a done-summary', () => {
      const patterns = new ClaudePatterns()
      const tail = stripped.split('\n').slice(-100).join('\n')
      const sp = patterns.getLastSpinnerLine(tail)
      expect(sp?.kind).toBe('done')
    })
  })

  describe('ACTIVE (positive): live spinner "✽ Ionizing…" is the bottom-most spinner line', () => {
    // identity-mgr-cliauth_2026-06-01T22-47-39 (server capture)
    const stripped = read('active-live-spinner.stripped.txt')
    const ansi = read('active-live-spinner.ansi.txt')

    it('MUST detect active from stripped content alone', () => {
      const detector = new ClaudeDetector()
      const result = detector.detect(stripped)
      expect(result.primary).toBe('active')
    })

    it('MUST detect active from stripped + ansi content', () => {
      const detector = new ClaudeDetector()
      const result = detector.detect(stripped, ansi)
      expect(result.primary).toBe('active')
    })

    it('the bottom-most spinner-form line is classified as live', () => {
      const patterns = new ClaudePatterns()
      const tail = stripped.split('\n').slice(-100).join('\n')
      const sp = patterns.getLastSpinnerLine(tail)
      expect(sp?.kind).toBe('live')
    })
  })
})

describe('DONE-indicator model — synthetic behavior', () => {
  const detector = () => new ClaudeDetector()

  it('done-summary as bottom spinner + stale live spinner above => idle', () => {
    const lines: string[] = []
    for (let i = 0; i < 60; i++) lines.push(`line ${i}: conversation`)
    lines.push('✻ Pondering… (29s · ↓ 1.9k tokens)') // STALE live spinner, high in scrollback
    for (let i = 0; i < 20; i++) lines.push(`  result line ${i}`)
    lines.push('✻ Cooked for 29s') // DONE summary = bottom-most spinner-form line
    lines.push('')
    lines.push('─'.repeat(76))
    lines.push('❯ ')
    lines.push('─'.repeat(76))
    lines.push('  ⏵⏵ accept edits on (shift+tab to cycle)        ← for agents')
    const result = detector().detect(lines.join('\n'))
    expect(result.primary).toBe('idle')
    expect(result.reason?.primary).toContain('turn complete')
  })

  it('live spinner as bottom-most spinner-form line => active', () => {
    const lines: string[] = []
    for (let i = 0; i < 80; i++) lines.push(`line ${i}: conversation`)
    lines.push('✻ Worked for 1m 55s') // earlier done summary
    for (let i = 0; i < 5; i++) lines.push(`  more output ${i}`)
    lines.push('✽ Ionizing… (18m 48s · ↓ 6.1k tokens)') // LIVE spinner is now lowest
    lines.push('')
    lines.push('─'.repeat(76))
    lines.push('❯ ')
    lines.push('─'.repeat(76))
    lines.push('  ⏵⏵ accept edits on · esc to interrupt')
    const result = detector().detect(lines.join('\n'))
    expect(result.primary).toBe('active')
    expect(result.reason?.primary).toContain('live spinner')
  })

  it('done-summary gates the last-10 / last-20 active fallbacks (no false active)', () => {
    // A stale live spinner sits within 20 lines of the end, but the bottom-most
    // spinner-form line is a done summary => turn complete => fallbacks suppressed.
    const lines: string[] = []
    for (let i = 0; i < 80; i++) lines.push(`line ${i}: conversation`)
    lines.push('✻ Marinating… (2m · ↓ 3k tokens)') // stale live, within last 20
    lines.push('  some tool output')
    lines.push('  more tool output')
    lines.push('✻ Simmered for 44s') // DONE summary below it = current state
    lines.push('  9 tasks (3 done, 1 in progress)')
    const result = detector().detect(lines.join('\n'))
    expect(result.primary).toBe('idle')
  })

  it('no spinner-form line at all => idle fallback (unchanged)', () => {
    const result = detector().detect('Command completed\nReady for input\n> ')
    expect(result.primary).toBe('idle')
    expect(result.reason?.primary).toBe('no active indicators')
  })

  it('background shell "⎿ Running…" is out of scope (not ✻-form) and does not force active', () => {
    const lines: string[] = []
    for (let i = 0; i < 40; i++) lines.push(`line ${i}`)
    lines.push('● Bash(long task)')
    lines.push('  ⎿  Running… Do in the background (↓ to manage)')
    lines.push('✻ Brewed for 12s') // turn complete summary is the bottom spinner-form line
    lines.push('')
    lines.push('─'.repeat(76))
    lines.push('❯ ')
    lines.push('─'.repeat(76))
    lines.push('  ⏵⏵ accept edits on        ← for agents')
    const result = detector().detect(lines.join('\n'))
    expect(result.primary).toBe('idle')
  })
})
