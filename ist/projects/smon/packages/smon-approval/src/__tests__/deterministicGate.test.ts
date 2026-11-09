import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { PermissionRequest } from '@ist/sbot'

// Mock allowedTools so we can drive the allowedTools branch deterministically.
vi.mock('../allowedTools.js', () => ({
  shouldAutoApprove: vi.fn(() => ({ approved: false })),
}))

import { shouldAutoApprove } from '../allowedTools.js'
import { evaluateTierD } from '../deterministicGate.js'
import { AutoApproveRules } from '../autoApproveRules.js'

function req(partial: Partial<PermissionRequest>): PermissionRequest {
  return {
    type: 'bash',
    action: 'run',
    target: '',
    fullMatch: '',
    isQuestion: true,
    ...partial,
  }
}

describe('evaluateTierD (Tier D deterministic gate)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(shouldAutoApprove).mockReturnValue({ approved: false })
  })

  it('1) DENY: safety denylist (dangerous) always wins, even over allowedTools', () => {
    // allowedTools says approve, but a dangerous command must still DENY.
    vi.mocked(shouldAutoApprove).mockReturnValue({ approved: true, reason: 'all' })
    const v = evaluateTierD('s', req({ type: 'bash', target: 'rm -rf /' }))
    expect(v.outcome).toBe('DENY')
    expect(v.rule).toBe('deny')
    expect(v.reason).toContain('tierD:deny')
  })

  it('2) MATCH: autoApproveRules regex takes precedence over allowedTools/safe', () => {
    const rules = new AutoApproveRules(['deploy-service'])
    const v = evaluateTierD('s', req({ target: 'deploy-service --now' }), { autoApproveRules: rules })
    expect(v.outcome).toBe('MATCH')
    expect(v.rule).toBe('rule')
    expect(v.reason).toContain('tierD:rule:deploy-service')
  })

  it('3) RETIRED: profile allowedTools no longer yields a MATCH', () => {
    // M2c/de-Claude: even when a profile's allowedTools WOULD match, the gate
    // must NOT auto-approve — deterministic approval is regex-only now. A
    // non-safe, non-regex-matched command therefore falls through to NO_MATCH.
    vi.mocked(shouldAutoApprove).mockReturnValue({ approved: true, reason: 'Matched pattern: Bash(git:*)' })
    const v = evaluateTierD('s', req({ target: 'git merge feature' }))
    expect(v.outcome).toBe('NO_MATCH')
    expect(v.rule).toBe('none')
  })

  it('4) MATCH: safety allowlist (SAFE) for known-safe commands', () => {
    const v = evaluateTierD('s', req({ type: 'bash', target: 'git status' }))
    expect(v.outcome).toBe('MATCH')
    expect(v.rule).toBe('safe')
    expect(v.reason).toContain('tierD:safe')
  })

  it('4) MATCH: read-only operations are SAFE', () => {
    const v = evaluateTierD('s', req({ type: 'read', action: 'read', target: '/some/file' }))
    expect(v.outcome).toBe('MATCH')
    expect(v.rule).toBe('safe')
  })

  it('5) NO_MATCH: ambiguous command defers to Tier B', () => {
    const v = evaluateTierD('s', req({ type: 'bash', target: 'frobnicate --xyz' }))
    expect(v.outcome).toBe('NO_MATCH')
    expect(v.rule).toBe('none')
  })

  it('order: DENY beats autoApproveRules (a rule cannot approve a dangerous target)', () => {
    const rules = new AutoApproveRules(['rm -rf'])
    const v = evaluateTierD('s', req({ type: 'bash', target: 'rm -rf /' }), { autoApproveRules: rules })
    expect(v.outcome).toBe('DENY')
  })
})
