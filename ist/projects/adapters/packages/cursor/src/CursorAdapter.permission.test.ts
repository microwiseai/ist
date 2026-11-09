/**
 * CursorAdapter — structured permission contract tests (cursor-agent v2026.05.24).
 *
 * Covers the de-Claude additive surface:
 *   - CursorExtendedPatterns.extractPermissionRequest() → { kind:'exec', target }
 *   - CursorExtendedPatterns.canFire()                  → fire-safety gate
 *   - CursorAdapter.getApprovalKeys()                   → approval keymap
 *
 * Cursor has an EXEC approval box only (edits auto-apply → no apply_patch UI).
 */
import { describe, it, expect } from 'vitest'
import { CursorAdapter } from './CursorAdapter'
import type { IExtendedPatternProvider } from '@ist/adapters-core'

// ── Measured fixture: Cursor exec approval box ──
const EXEC_BOX = [
  'Run this command?',
  'Not in allowlist: rm -rf build',
  ' → Run (once) (y) / Add Shell(rm) to allowlist? (tab) / Auto-run everything (shift+tab)'
].join('\n')

const EXEC_BOX_SIMPLE_CMD = [
  'Run this command?',
  'Not in allowlist: npm run build'
].join('\n')

const UNRELATED = 'Generating...\n● thinking\nsome tool output'

const adapter = new CursorAdapter()
const patterns = adapter.getStatusPatternProvider() as IExtendedPatternProvider

describe('CursorExtendedPatterns.extractPermissionRequest', () => {
  it('extracts the exec command as { kind:exec, target }', () => {
    expect(patterns.extractPermissionRequest!(EXEC_BOX)).toEqual({
      kind: 'exec',
      target: 'rm -rf build'
    })
  })

  it('extracts target even without the hotkey option line', () => {
    expect(patterns.extractPermissionRequest!(EXEC_BOX_SIMPLE_CMD)).toEqual({
      kind: 'exec',
      target: 'npm run build'
    })
  })

  it('returns null for unrelated content', () => {
    expect(patterns.extractPermissionRequest!(UNRELATED)).toBeNull()
  })

  it('never exposes raw box/ANSI text — only the normalized target', () => {
    const req = patterns.extractPermissionRequest!(EXEC_BOX)!
    expect(req.target).toBe('rm -rf build')
    expect(req.target).not.toContain('Not in allowlist')
    expect(req.target).not.toContain('(y)')
  })
})

describe('CursorExtendedPatterns.canFire', () => {
  it('is true when the "Run this command?" box is present', () => {
    expect(patterns.canFire!(EXEC_BOX)).toBe(true)
    expect(patterns.canFire!(EXEC_BOX_SIMPLE_CMD)).toBe(true)
  })

  it('is false for unrelated content', () => {
    expect(patterns.canFire!(UNRELATED)).toBe(false)
  })
})

describe('CursorExtendedPatterns delegation', () => {
  it('delegates base IStatusPatternProvider methods (cliType, getPatterns)', () => {
    expect(patterns.cliType).toBe('cursor')
    expect(Array.isArray(patterns.getPatterns())).toBe(true)
  })
})

describe('CursorAdapter.getApprovalKeys', () => {
  it('falls back to y / Tab / n(+Enter) with no content', () => {
    expect(adapter.getApprovalKeys()).toEqual({
      yes: { keys: 'y', sendEnter: false },
      yesRemember: { keys: 'Tab', sendEnter: false },
      no: { keys: 'n', sendEnter: true }
    })
  })

  it('dynamically parses displayed hotkeys from the box (y → yes, tab → yesRemember)', () => {
    const keys = adapter.getApprovalKeys(EXEC_BOX)
    expect(keys.yes).toEqual({ keys: 'y', sendEnter: false })
    expect(keys.yesRemember).toEqual({ keys: 'Tab', sendEnter: false })
    // Cursor-specific reject: n → reason box → Enter.
    expect(keys.no).toEqual({ keys: 'n', sendEnter: true })
  })

  it('always encodes no as multi-step (sendEnter:true), yes/yesRemember as false', () => {
    for (const fixture of [undefined, EXEC_BOX, EXEC_BOX_SIMPLE_CMD]) {
      const keys = adapter.getApprovalKeys(fixture as any)
      expect(keys.no.sendEnter).toBe(true)
      expect(keys.yes.sendEnter).toBe(false)
      expect(keys.yesRemember!.sendEnter).toBe(false)
    }
  })
})
