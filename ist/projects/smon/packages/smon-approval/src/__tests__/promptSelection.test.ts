import { describe, it, expect } from 'vitest'
import { resolveApprovalOption } from '../promptSelection.js'

describe('resolveApprovalOption (P1 selection policy)', () => {
  it('fires option 1 for a binary Yes/No prompt', () => {
    const r = resolveApprovalOption('Do you want to proceed?\n❯ 1. Yes\n  2. No')
    expect(r).toEqual({ action: 'fire', index: 1, label: 'Yes', note: expect.stringContaining('approve option 1') })
  })

  it('selects the plain-approve option, NEVER approve-and-remember', () => {
    const ternary = [
      '❯ 1. Yes',
      "  2. Yes, and don't ask again for git push commands in this project",
      '  3. No',
    ].join('\n')
    const r = resolveApprovalOption(ternary)
    expect(r.action).toBe('fire')
    if (r.action === 'fire') expect(r.index).toBe(1)
  })

  it('escalates multi-select prompts (no blind toggle)', () => {
    const multi = '❯ 1. Yes\n  2. No\n(space to toggle, enter to confirm)'
    const r = resolveApprovalOption(multi)
    expect(r.action).toBe('escalate')
    expect(r.note).toContain('multi-select')
  })

  it('escalates when no menu parses (fail-safe: no blind option 1)', () => {
    const r = resolveApprovalOption('working... no menu here')
    expect(r.action).toBe('escalate')
    expect(r.note).toContain('no blind option 1')
  })

  it('carries the parsed option label (for imessenger key --expect)', () => {
    const r = resolveApprovalOption("❯ 1. Yes\n  2. Yes, and don't ask again\n  3. No")
    expect(r).toMatchObject({ action: 'fire', index: 1, label: 'Yes' })
  })

  it('escalates a structured menu that has no plain-approve option', () => {
    const noApprove = "❯ 1. Yes, and don't ask again\n  2. No"
    const r = resolveApprovalOption(noApprove)
    expect(r.action).toBe('escalate')
    expect(r.note).toContain('no plain-approve')
  })
})
