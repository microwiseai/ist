import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import {
  extractPromptRegion,
  selectScreenDetail,
  formatEscalationNotice,
  parseEscalationDetail,
  formatTargetLine,
} from '../escalationDetail.js'

// Real Claude Code 2.1.283 captures (copied from sbot/src/__tests__/fixtures).
const FX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'claude-2.1.283')
const fx = (name: string) => readFileSync(join(FX, name), 'utf8')

const first = (a: string[]) => a[0].trim()
const last = (a: string[]) => a[a.length - 1].trim()

describe('parseEscalationDetail', () => {
  it('accepts line/prompt/full/tail:N (case-insensitive) and tail → tail:20', () => {
    expect(parseEscalationDetail('line')).toBe('line')
    expect(parseEscalationDetail('PROMPT')).toBe('prompt')
    expect(parseEscalationDetail('full')).toBe('full')
    expect(parseEscalationDetail('tail:30')).toBe('tail:30')
    expect(parseEscalationDetail('tail')).toBe('tail:20')
  })
  it('rejects junk', () => {
    for (const v of ['', 'tail:', 'tail:0', 'tail:x', 'screen', undefined, 3]) {
      expect(parseEscalationDetail(v)).toBeNull()
    }
  })
})

describe("extractPromptRegion — real Claude 2.1.283 captures", () => {
  it('ellipsis-wrapped: Bash command … Esc to cancel, full command, no transcript', () => {
    const r = extractPromptRegion(fx('ellipsis-wrapped.txt'))
    expect(r.found).toBe(true)
    expect(r.top).toBe('rule')
    expect(first(r.lines)).toBe('Bash command')
    expect(last(r.lines)).toBe('Esc to cancel · Tab to amend')
    const text = r.lines.join('\n')
    expect(text).toContain('TAIL_END_MARKER_2') // wrapped command's 2nd line kept
    expect(text).toContain('4. No')
    expect(text).not.toContain('Claude Code v2.1.283')
    expect(text).not.toContain('/clear')
    expect(text).not.toContain('Waiting…') // tool-call echo above the dialog excluded
  })

  it('multiline-41: all 41 command lines kept, no width truncation', () => {
    const r = extractPromptRegion(fx('multiline-41.txt'))
    expect(first(r.lines)).toBe('Bash command')
    const text = r.lines.join('\n')
    for (let i = 0; i < 40; i++) expect(text).toContain(`line_${String(i).padStart(2, '0')}_`)
    expect(text).toContain('LONG_TAIL_MARKER')
    expect(text).toContain('line_39_' + 'x'.repeat(60)) // long lines intact
  })

  it('overflow-92-lines: dialog head scrolled off → topClipped, region = screen top..footer', () => {
    const r = extractPromptRegion(fx('overflow-92-lines.txt'))
    expect(r.found).toBe(true)
    expect(r.topClipped).toBe(true)
    expect(first(r.lines)).toBe('│ echo huge_064')
    expect(last(r.lines)).toBe('Esc to cancel · Tab to amend')
  })

  it('parallel: only the live dialog, not the queued second Bash call above it', () => {
    const r = extractPromptRegion(fx('parallel.txt'))
    const text = r.lines.join('\n')
    expect(first(r.lines)).toBe('Bash command')
    expect(text).toContain('PAR_A')
    expect(text).not.toContain('PAR_B')
  })

  it('stale-header: dialog body only (older Bash() echo lines excluded)', () => {
    const r = extractPromptRegion(fx('stale-header.txt'))
    expect(first(r.lines)).toBe('Bash command')
    expect(r.lines.join('\n')).not.toContain('(done)')
  })

  it('non-permission modal (AskUserQuestion-style menu): skips the inter-option rule, stops at footer', () => {
    const r = extractPromptRegion(fx('non-permission-modal.txt'))
    expect(r.found).toBe(true)
    expect(first(r.lines)).toBe('☐ Model switch')
    expect(last(r.lines)).toBe('Enter to select · ↑/↓ to navigate · Esc to cancel')
    const text = r.lines.join('\n')
    expect(text).toContain('1. Switch automatically')
    expect(text).toContain('4. Chat about this') // below the separator rule
    expect(text).not.toContain('safeguards stopped the response') // transcript above
    expect(text).not.toContain('Waiting for API response') // status line below footer
    // The 200-wide separator rule is compacted.
    expect(r.lines.some((l) => l === '─'.repeat(20))).toBe(true)
  })

  it('e2e ternary prompt (2.1.156, boxed welcome header on screen)', () => {
    const screen = readFileSync(join(FX, '..', 'claude-ternary-prompt-2.1.156.txt'), 'utf8')
    const r = extractPromptRegion(screen)
    expect(first(r.lines)).toBe('Bash command')
    expect(last(r.lines)).toBe('Esc to cancel · Tab to amend · ctrl+e to explain')
    expect(r.lines.join('\n')).not.toContain('Welcome back')
  })
})

describe('extractPromptRegion — non-Claude confirm prompts', () => {
  const noise = ['• I ran the tests.', '└ Read package.json', '', 'some older output', '']

  it('codex exec confirm → title anchor', () => {
    const screen = [
      ...noise,
      'Would you like to run the following command?',
      '',
      '  $ npm run build',
      '',
      '› 1. Yes, proceed (y)',
      "  2. Yes, and don't ask again for commands that start with `npm` (p)",
      '  3. No, and tell Codex what to do differently (esc)',
      '',
      'Press enter to confirm or esc to cancel',
    ].join('\n')
    const r = extractPromptRegion(screen)
    expect(r.top).toBe('title')
    expect(first(r.lines)).toBe('Would you like to run the following command?')
    expect(last(r.lines)).toBe('Press enter to confirm or esc to cancel')
    expect(r.lines.join('\n')).not.toContain('older output')
  })

  it('agy run prompt → stacked titles kept', () => {
    const screen = [
      ...noise,
      'Requesting permission for:',
      '',
      '  Run this command?',
      '  $ npm run build',
      '',
      '  1. Yes, run command',
      '  2. No, and tell agy what to do differently',
      '',
      'esc to cancel',
    ].join('\n')
    const r = extractPromptRegion(screen)
    expect(first(r.lines)).toBe('Requesting permission for:')
    expect(last(r.lines)).toBe('esc to cancel')
  })

  it('copilot approval box → title anchor', () => {
    const screen = [...noise, 'Execute shell command', 'echo hi > approve_test.txt', '> Allow once', '  Always allow', '  Deny', 'Enter to select · Esc to cancel'].join('\n')
    const r = extractPromptRegion(screen)
    expect(first(r.lines)).toBe('Execute shell command')
    expect(r.lines).toHaveLength(6)
  })

  it('boxed prompt (╭ … ╰) → box anchor', () => {
    const screen = ['old line', '╭──────────╮', '│ Allow command? │', '│ rm x │', '╰──────────╯', '[y/n]'].join('\n')
    const r = extractPromptRegion(screen)
    expect(r.top).toBe('box')
    expect(first(r.lines)).toBe('╭──────────╮')
  })

  it('no footer → not found', () => {
    expect(extractPromptRegion('just some\noutput\n❯ ').found).toBe(false)
  })
})

describe('selectScreenDetail — modes', () => {
  const screen = fx('ellipsis-wrapped.txt')

  it("'line' → no block", () => {
    expect(selectScreenDetail(screen, 'line')).toBeNull()
  })

  it("'tail:N' → last N non-blank lines", () => {
    const d = selectScreenDetail(screen, 'tail:3')!
    expect(d.label).toBe('tail 3')
    expect(d.lines).toEqual(['   3. Yes, and switch to auto mode · auto mode handles these prompts for you', '   4. No', ' Esc to cancel · Tab to amend'])
  })

  it("'full' → whole screen (blank runs collapsed, trailing blanks dropped)", () => {
    const d = selectScreenDetail(screen, 'full')!
    expect(d.lines[0]).toContain('Claude Code v2.1.283')
    expect(last(d.lines)).toBe('Esc to cancel · Tab to amend')
    expect(d.lines.some((l, i) => l === '' && d.lines[i + 1] === '')).toBe(false)
  })

  it("'prompt' found → extracted=true", () => {
    const d = selectScreenDetail(screen, 'prompt')!
    expect(d.extracted).toBe(true)
    expect(d.label).toBe('prompt')
  })

  it("'prompt' not found → tail fallback, labelled, extracted=false", () => {
    const s = Array.from({ length: 40 }, (_, i) => `out ${i}`).join('\n')
    const d = selectScreenDetail(s, 'prompt')!
    expect(d.extracted).toBe(false)
    expect(d.label).toContain('fallback')
    expect(d.lines).toHaveLength(20)
    expect(last(d.lines)).toBe('out 39')
  })

  it("'prompt' clipped head → label says so", () => {
    expect(selectScreenDetail(fx('overflow-92-lines.txt'), 'prompt')!.label).toBe('prompt (top not on screen)')
  })

  it('line cap drops the EARLIEST lines and reports the count', () => {
    const s = Array.from({ length: 300 }, (_, i) => `row ${i}`).join('\n')
    const d = selectScreenDetail(s, 'full')!
    expect(d.lines).toHaveLength(150)
    expect(d.omitted).toBe(150)
    expect(last(d.lines)).toBe('row 299')
  })

  it('byte cap (12KB) drops the earliest lines', () => {
    const s = Array.from({ length: 100 }, (_, i) => `${i}:` + 'y'.repeat(500)).join('\n')
    const d = selectScreenDetail(s, 'full')!
    const bytes = d.lines.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0)
    expect(bytes).toBeLessThanOrEqual(12 * 1024)
    expect(d.omitted).toBeGreaterThan(0)
    expect(d.lines[d.lines.length - 1].startsWith('99:')).toBe(true)
  })

  it('no per-line width truncation (400-char line kept whole)', () => {
    const long = 'z'.repeat(400)
    const d = selectScreenDetail(`a\n${long}`, 'tail:5')!
    expect(d.lines).toContain(long)
  })
})

describe('formatEscalationNotice', () => {
  const screen = fx('multiline-41.txt')

  it("'line' → reason only (legacy)", () => {
    expect(formatEscalationNotice('bash:execute — no match', screen, 'line', { target: 'x' })).toBe('bash:execute — no match')
  })

  it("'prompt' → reason, target, delimited block", () => {
    const msg = formatEscalationNotice('bash:execute — no match', screen, 'prompt', { target: 'python3 -c "print(0)"\necho hi', truncated: true })
    const lines = msg.split('\n')
    expect(lines[0]).toBe('bash:execute — no match')
    expect(lines[1]).toBe('target [truncated on screen]: python3 -c "print(0)"')
    expect(lines[2]).toBe('        echo hi')
    expect(lines[3]).toBe('──────── screen: prompt ────────')
    expect(lines[4]).toBe(' Bash command')
    expect(msg.endsWith('Esc to cancel · Tab to amend\n' + '─'.repeat(24))).toBe(true)
  })

  it('omitted marker is rendered first in the block', () => {
    const s = Array.from({ length: 200 }, (_, i) => `r${i}`).join('\n')
    const msg = formatEscalationNotice('x', s, 'full')
    expect(msg.split('\n')[2]).toBe('… (50 earlier lines omitted)')
  })

  it('no target → no target line', () => {
    expect(formatTargetLine(null)).toBeNull()
    expect(formatTargetLine({ target: '' })).toBeNull()
  })
})
