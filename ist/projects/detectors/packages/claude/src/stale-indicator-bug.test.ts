import { describe, it, expect } from 'vitest'
import { ClaudeDetector } from './ClaudeDetector.js'
import { readFileSync } from 'fs'
import { join } from 'path'

describe('stale indicator bug - active should not be marked idle', () => {
  const detector = new ClaudeDetector()
  const dumpDir = join(process.env.HOME!, '.ist/debug/captures')
  const prefix = 'detector-mgr-w1_2026-05-24T15-52-13'

  it('should detect active from stripped content (no ansi)', () => {
    const stripped = readFileSync(join(dumpDir, `${prefix}_local-stripped.txt`), 'utf-8')
    const result = detector.detect(stripped)
    
    console.log('Result (stripped only):', JSON.stringify({ primary: result.primary, reason: result.reason }, null, 2))
    
    // line 65: "* Propagating…" is active indicator, line 68: separator
    // This SHOULD be active, not idle
    expect(result.primary).toBe('active')
  })

  it('should detect active from stripped + ansi content', () => {
    const stripped = readFileSync(join(dumpDir, `${prefix}_local-stripped.txt`), 'utf-8')
    const ansi = readFileSync(join(dumpDir, `${prefix}_local-ansi.txt`), 'utf-8')
    const result = detector.detect(stripped, ansi)
    
    console.log('Result (stripped + ansi):', JSON.stringify({ primary: result.primary, reason: result.reason }, null, 2))
    
    expect(result.primary).toBe('active')
  })

  it('should detect active from server stripped + ansi content', () => {
    const stripped = readFileSync(join(dumpDir, `${prefix}_server-stripped.txt`), 'utf-8')
    const ansi = readFileSync(join(dumpDir, `${prefix}_server-ansi.txt`), 'utf-8')
    const result = detector.detect(stripped, ansi)
    
    console.log('Result (server stripped + ansi):', JSON.stringify({ primary: result.primary, reason: result.reason }, null, 2))
    
    expect(result.primary).toBe('active')
  })

  it('should detect active with synthetic layout (indicator above separator)', () => {
    // 실제 Claude Code 레이아웃 재현
    const lines: string[] = []
    for (let i = 0; i < 90; i++) lines.push(`line ${i}: conversation`)
    lines.push('● Bash(some command)')
    lines.push('  ⎿  Running…')
    lines.push('')
    lines.push('✻ Thinking… (30s · ↓ 200 tokens)')  // active indicator
    lines.push('')
    lines.push('─'.repeat(80))  // separator
    lines.push('❯ ')
    lines.push('─'.repeat(80))  // separator
    lines.push('  esc to interrupt')

    const content = lines.join('\n')
    const result = detector.detect(content)
    
    console.log('Result (synthetic):', JSON.stringify({ primary: result.primary, reason: result.reason }, null, 2))
    
    expect(result.primary).toBe('active')
  })
})
