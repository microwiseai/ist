/**
 * Tests for the WS4 audit decorator (src/cli/auditedHandler.ts).
 *
 *  - createAuditedHandler: action mapping, parseTier/reason/matchedPattern/
 *    severity capture, result pass-through, and exception isolation.
 *  - resolveAuditRequest: Medium #2 canonical-override precedence for non-Claude
 *    CLIs vs the Claude-oriented fallback.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { parseTier } from '@ist/smon-audit'
import type { ApprovalResult } from '@ist/smon-core'

// Mock the two request-resolution collaborators so resolveAuditRequest's
// precedence can be asserted deterministically (no real adapters / tmux).
vi.mock('../cli/patternProvider.js', () => ({
  extractCanonicalRequest: vi.fn(),
}))
vi.mock('@ist/sbot', () => ({
  detectPermissionRequest: vi.fn(),
}))

import { extractCanonicalRequest } from '../cli/patternProvider.js'
import { detectPermissionRequest } from '@ist/sbot'
import {
  createAuditedHandler,
  resolveAuditRequest,
  ACTION_TO_AUDIT,
  type AuditSink,
  type AuditedHandlerCtx,
} from '../cli/auditedHandler.js'

const FIXED_TS = '2026-09-13T00:00:00.000Z'

/** A stub Approver that returns a fixed ApprovalResult. */
function stubApprover(result: ApprovalResult) {
  const handlePermission = vi.fn().mockResolvedValue(result)
  return { approver: { handlePermission }, handlePermission }
}

/** A capturing audit sink. */
function captureSink(): AuditSink & { entries: any[] } {
  const entries: any[] = []
  return { entries, record: (e) => entries.push(e) }
}

function baseCtx(overrides: Partial<AuditedHandlerCtx> = {}): AuditedHandlerCtx {
  return {
    manager: 'mgr',
    resolveCliType: () => 'claude',
    resolveRequest: () => ({ type: 'bash', target: 'ls -la' }),
    now: () => FIXED_TS,
    ...overrides,
  }
}

describe('createAuditedHandler — action mapping + capture', () => {
  const cases: Array<{
    action: ApprovalResult['action']
    reason: string
    expectVerb: 'approve' | 'reject' | 'escalate' | 'skip'
    expectTier: string
    expectMatched?: string
  }> = [
    { action: 'approved', reason: 'tierD:rule:^ls\\b', expectVerb: 'approve', expectTier: 'tierD-rule', expectMatched: '^ls\\b' },
    { action: 'rejected', reason: 'tierB:too risky', expectVerb: 'reject', expectTier: 'tierB' },
    { action: 'escalated', reason: 'tierD:deny:sudo', expectVerb: 'escalate', expectTier: 'tierD-deny' },
    { action: 'skipped', reason: 'circuit-open (threshold reached)', expectVerb: 'skip', expectTier: 'circuit' },
  ]

  for (const c of cases) {
    it(`maps '${c.action}' → '${c.expectVerb}' with tier '${c.expectTier}'`, async () => {
      const result: ApprovalResult = {
        action: c.action,
        reason: c.reason,
        consecutiveApproves: 1,
        severity: 'manual',
      }
      const { approver } = stubApprover(result)
      const sink = captureSink()
      const handler = createAuditedHandler(approver, sink, baseCtx())

      const out = await handler.handlePermission('w1', 'SCREEN', { consecutiveApproves: 0 })

      // Pass-through: exact same object returned.
      expect(out).toBe(result)

      // Exactly one record with the mapped decision.
      expect(sink.entries).toHaveLength(1)
      const e = sink.entries[0]
      expect(e.decision.action).toBe(c.expectVerb)
      expect(ACTION_TO_AUDIT[c.action]).toBe(c.expectVerb)
      expect(e.decision.tier).toBe(c.expectTier)
      expect(e.decision.tier).toBe(parseTier(c.reason)) // tier is parseTier(reason)
      expect(e.decision.reason).toBe(c.reason)
      expect(e.ts).toBe(FIXED_TS)
      expect(e.session).toBe('w1')
      expect(e.manager).toBe('mgr')
      expect(e.cliType).toBe('claude')
      expect(e.request).toEqual({ type: 'bash', target: 'ls -la' })
      expect(e.severity).toBe('manual')
      if (c.expectMatched) {
        expect(e.decision.matchedPattern).toBe(c.expectMatched)
      } else {
        expect(e.decision.matchedPattern).toBeUndefined()
      }
    })
  }
})

describe('createAuditedHandler — exception isolation', () => {
  const result: ApprovalResult = { action: 'approved', reason: 'tierD:safe:x', consecutiveApproves: 1 }

  it('returns the original result even when the sink throws', async () => {
    const { approver } = stubApprover(result)
    const throwingSink: AuditSink = {
      record: () => {
        throw new Error('disk full')
      },
    }
    const handler = createAuditedHandler(approver, throwingSink, baseCtx())
    await expect(
      handler.handlePermission('w1', 'S', { consecutiveApproves: 0 })
    ).resolves.toBe(result)
  })

  it('returns the original result even when a resolver throws', async () => {
    const { approver } = stubApprover(result)
    const sink = captureSink()
    const handler = createAuditedHandler(
      approver,
      sink,
      baseCtx({
        resolveRequest: () => {
          throw new Error('resolver boom')
        },
      })
    )
    const out = await handler.handlePermission('w1', 'S', { consecutiveApproves: 0 })
    expect(out).toBe(result)
    expect(sink.entries).toHaveLength(0) // record never reached, but no crash
  })

  it('does not swallow an error thrown by the wrapped approver itself', async () => {
    const approver = {
      handlePermission: vi.fn().mockRejectedValue(new Error('approver down')),
    }
    const sink = captureSink()
    const handler = createAuditedHandler(approver, sink, baseCtx())
    await expect(
      handler.handlePermission('w1', 'S', { consecutiveApproves: 0 })
    ).rejects.toThrow('approver down')
    expect(sink.entries).toHaveLength(0)
  })
})

describe('resolveAuditRequest — Medium #2 canonical-override precedence', () => {
  beforeEach(() => {
    vi.mocked(extractCanonicalRequest).mockReset()
    vi.mocked(detectPermissionRequest).mockReset()
  })

  it('non-Claude: adapter canonical OVERRIDES the Claude parse (exec→bash)', () => {
    vi.mocked(extractCanonicalRequest).mockReturnValue({ kind: 'exec', target: 'pytest -q' })
    const req = resolveAuditRequest('SCREEN', 'codex')
    expect(req).toEqual({ type: 'bash', target: 'pytest -q' })
    // Canonical won → the Claude parser is never consulted.
    expect(detectPermissionRequest).not.toHaveBeenCalled()
  })

  it('non-Claude: apply_patch canonical maps to edit', () => {
    vi.mocked(extractCanonicalRequest).mockReturnValue({ kind: 'apply_patch', target: 'src/x.ts' })
    expect(resolveAuditRequest('S', 'codex')).toEqual({ type: 'edit', target: 'src/x.ts' })
  })

  it('non-Claude: unmapped canonical kind is preserved as-is', () => {
    vi.mocked(extractCanonicalRequest).mockReturnValue({ kind: 'network', target: 'example.com' })
    expect(resolveAuditRequest('S', 'codex')).toEqual({ type: 'network', target: 'example.com' })
  })

  it('non-Claude with NO adapter canonical → falls back to Claude parse', () => {
    vi.mocked(extractCanonicalRequest).mockReturnValue(null)
    vi.mocked(detectPermissionRequest).mockReturnValue({ type: 'bash', target: 'fallback', action: 'execute', fullMatch: '', isQuestion: true } as any)
    const req = resolveAuditRequest('S', 'codex')
    expect(extractCanonicalRequest).toHaveBeenCalled()
    expect(req).toEqual({ type: 'bash', target: 'fallback' })
  })

  it('Claude cliType: canonical extractor is skipped, Claude parse used', () => {
    vi.mocked(detectPermissionRequest).mockReturnValue({ type: 'edit', target: 'a.ts', action: 'edit', fullMatch: '', isQuestion: true } as any)
    const req = resolveAuditRequest('S', 'claude')
    expect(extractCanonicalRequest).not.toHaveBeenCalled()
    expect(req).toEqual({ type: 'edit', target: 'a.ts' })
  })

  it('unparseable / nothing detected → { type: "unknown" }', () => {
    vi.mocked(detectPermissionRequest).mockReturnValue(null as any)
    expect(resolveAuditRequest('S', undefined)).toEqual({ type: 'unknown' })
  })
})

describe('createAuditedHandler — consecutive-duplicate suppression', () => {
  const skip: ApprovalResult = { action: 'skipped', reason: 'Already escalated (waiting for manual handling)' } as ApprovalResult

  function seq(results: ApprovalResult[], ctx: Partial<AuditedHandlerCtx> = {}) {
    const handlePermission = vi.fn()
    for (const r of results) handlePermission.mockResolvedValueOnce(r)
    const sink = captureSink()
    const h = createAuditedHandler({ handlePermission } as any, sink, baseCtx(ctx))
    return { h, sink }
  }

  it('records a repeated identical skip only once (6s re-poll of the same waiting prompt)', async () => {
    const { h, sink } = seq([skip, skip, skip, skip])
    for (let i = 0; i < 4; i++) {
      const r = await h.handlePermission('w1', 'screen', {} as any)
      expect(r).toEqual(skip) // result still passed through every time
    }
    expect(sink.entries).toHaveLength(1)
  })

  it('records again when the verdict (reason/action) changes, and per session independently', async () => {
    const other: ApprovalResult = { action: 'skipped', reason: 'Circuit breaker open' } as ApprovalResult
    const { h, sink } = seq([skip, skip, other, skip, skip])
    await h.handlePermission('w1', 's', {} as any)
    await h.handlePermission('w2', 's', {} as any) // different session → recorded
    await h.handlePermission('w1', 's', {} as any) // changed reason → recorded
    await h.handlePermission('w1', 's', {} as any) // back to skip → recorded (not consecutive)
    await h.handlePermission('w1', 's', {} as any) // duplicate → suppressed
    expect(sink.entries.map((e) => [e.session, e.decision.reason])).toEqual([
      ['w1', skip.reason],
      ['w2', skip.reason],
      ['w1', other.reason],
      ['w1', skip.reason],
    ])
  })

  it('records again when the request target changes', async () => {
    let target = 'ls'
    const { h, sink } = seq([skip, skip, skip], { resolveRequest: () => ({ type: 'bash', target }) })
    await h.handlePermission('w1', 's', {} as any)
    await h.handlePermission('w1', 's', {} as any)
    target = 'rm -rf x'
    await h.handlePermission('w1', 's', {} as any)
    expect(sink.entries.map((e) => e.request.target)).toEqual(['ls', 'rm -rf x'])
  })

  it('never suppresses approve/reject (each sends a key = a distinct event)', async () => {
    const ok: ApprovalResult = { action: 'approved', reason: 'tierD:rule:^ls' } as ApprovalResult
    const { h, sink } = seq([ok, ok, ok])
    for (let i = 0; i < 3; i++) await h.handlePermission('w1', 's', {} as any)
    expect(sink.entries).toHaveLength(3)
  })

  it('dedupe:false records every call', async () => {
    const { h, sink } = seq([skip, skip], { dedupe: false })
    await h.handlePermission('w1', 's', {} as any)
    await h.handlePermission('w1', 's', {} as any)
    expect(sink.entries).toHaveLength(2)
  })
})

describe('createAuditedHandler — reset(session) (episode end, MED2)', () => {
  const skip: ApprovalResult = { action: 'skipped', reason: 'Already escalated (waiting for manual handling)' } as ApprovalResult

  it('the same prompt reappearing after reset is recorded again; other sessions unaffected', async () => {
    const handlePermission = vi.fn().mockResolvedValue(skip)
    const sink = captureSink()
    const h = createAuditedHandler({ handlePermission } as any, sink, baseCtx())
    await h.handlePermission('w1', 's', {} as any)
    await h.handlePermission('w2', 's', {} as any)
    await h.handlePermission('w1', 's', {} as any) // dup
    expect(sink.entries).toHaveLength(2)
    h.reset('w1') // human resolved the prompt; same command shows up again
    await h.handlePermission('w1', 's', {} as any)
    await h.handlePermission('w2', 's', {} as any) // w2 not reset → still dup
    expect(sink.entries.map((e) => e.session)).toEqual(['w1', 'w2', 'w1'])
  })
})

describe('createAuditedHandler — setDedupe(false) (no episode hook → record everything)', () => {
  it('records every decision once dedupe is turned off', async () => {
    const skip = { action: 'skipped', reason: 'Already escalated (waiting for manual handling)' } as ApprovalResult
    const handlePermission = vi.fn().mockResolvedValue(skip)
    const sink = captureSink()
    const h = createAuditedHandler({ handlePermission } as any, sink, baseCtx())
    await h.handlePermission('w1', 's', {} as any)
    await h.handlePermission('w1', 's', {} as any)
    expect(sink.entries).toHaveLength(1)
    h.setDedupe(false)
    await h.handlePermission('w1', 's', {} as any)
    await h.handlePermission('w1', 's', {} as any)
    expect(sink.entries).toHaveLength(3)
  })
})
