/**
 * CodexAdapter — structured permission contract tests (codex-cli 0.151.0, LIVE-verified).
 *
 * The command/patch approval UI is UNCHANGED from 0.144.6. Confirmed by live-capturing a real
 * authed codex 0.151.0 EXEC prompt (see EXEC_UI_0151 below — byte-identical options + footer,
 * plus a new situational "Reason:" line that does not affect any regex). The APPLY_PATCH header
 * and "…these files" option are present verbatim in the 0.151.0 binary; its live render was
 * blocked only by the container bwrap-namespace restriction (env, not a codex change).
 *
 * Covers the de-Claude additive surface:
 *   - CodexPatterns.extractPermissionRequest() → { kind, target }
 *   - CodexPatterns.canFire()                  → fire-safety gate
 *   - CodexAdapter.getApprovalKeys()           → approval keymap
 *
 * Uses measured real-terminal fixtures for EXEC and APPLY_PATCH prompts.
 */
import { describe, it, expect, vi } from 'vitest'
import * as fs from 'fs'

// Mock fs so importing the adapter never touches the real filesystem.
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof fs>('fs')
  return { ...actual, mkdirSync: vi.fn(), writeFileSync: vi.fn() }
})

import { CodexAdapter } from './CodexAdapter'

// ── Measured fixtures (headers 0.151.0-verified; option-labels/footer 0.144.6, pending live) ──

const EXEC_UI = [
  'Would you like to run the following command?',
  '',
  '  Environment: local',
  '',
  '  $ npm run build',
  '',
  '› 1. Yes, proceed (y)',
  '  2. Yes, and don\'t ask again for commands that start with `npm` (p)',
  '  3. No, and tell Codex what to do differently (esc)',
  '',
  'Press enter to confirm or esc to cancel'
].join('\n')

const APPLY_PATCH_UI = [
  '• Added src/foo.ts (+12 -3)',
  '    @@ some diff hunk @@',
  '    + added line',
  '    - removed line',
  '',
  'Would you like to make the following edits?',
  '',
  '› 1. Yes, proceed (y)',
  '  2. Yes, and don\'t ask again for these files (a)',
  '  3. No, and tell Codex what to do differently (esc)',
  '',
  'Press enter to confirm or esc to cancel'
].join('\n')

const APPLY_PATCH_MULTI = [
  '• Added src/a.ts (+3 -0)',
  '• Updated src/b.ts (+5 -1)',
  '• Deleted src/c.ts (+0 -9)',
  '',
  'Would you like to make the following edits?',
  '',
  '› 1. Yes, proceed (y)',
  '  2. Yes, and don\'t ask again for these files (a)',
  '  3. No, and tell Codex what to do differently (esc)',
  '',
  'Press enter to confirm'
].join('\n')

// ── Real live-captured 0.151.0 EXEC prompt (authed codex, docker ist-beta-handson) ──
// Verbatim ANSI-stripped capture. Note the new situational "Reason:" line and the smart
// apostrophe in "don’t"; the option labels/hotkeys and footer are identical to 0.144.6.
const EXEC_UI_0151 = [
  '  Would you like to run the following command?',
  '',
  '  Environment: local',
  '',
  '  Reason: Allow running the requested harmless echo command outside the unavailable sandbox?',
  '',
  '  $ echo hello-A',
  '',
  '› 1. Yes, proceed (y)',
  '  2. Yes, and don’t ask again for commands that start with `echo hello-A` (p)',
  '  3. No, and tell Codex what to do differently (esc)',
  '',
  '  Press enter to confirm or esc to cancel'
].join('\n')

const UNRELATED = 'codex ready\nWorking... esc to interrupt\n  └ readFile'

// Access the (non-exported) CodexPatterns via the adapter.
const adapter = new CodexAdapter()
const patterns = (adapter as any).statusPatternProvider

describe('CodexPatterns.extractPermissionRequest', () => {
  it('extracts exec command as { kind: exec, target }', () => {
    expect(patterns.extractPermissionRequest(EXEC_UI)).toEqual({
      kind: 'exec',
      target: 'npm run build'
    })
  })

  it('extracts exec command from the REAL live 0.151.0 prompt (with Reason line)', () => {
    expect(patterns.extractPermissionRequest(EXEC_UI_0151)).toEqual({
      kind: 'exec',
      target: 'echo hello-A'
    })
  })

  it('extracts single apply_patch file path', () => {
    expect(patterns.extractPermissionRequest(APPLY_PATCH_UI)).toEqual({
      kind: 'apply_patch',
      target: 'src/foo.ts'
    })
  })

  it('comma-joins multiple apply_patch file paths (Added/Updated/Deleted)', () => {
    expect(patterns.extractPermissionRequest(APPLY_PATCH_MULTI)).toEqual({
      kind: 'apply_patch',
      target: 'src/a.ts,src/b.ts,src/c.ts'
    })
  })

  it('returns null for unrelated content', () => {
    expect(patterns.extractPermissionRequest(UNRELATED)).toBeNull()
  })

  it('never exposes raw diff/ANSI text — only the normalized target', () => {
    const req = patterns.extractPermissionRequest(APPLY_PATCH_UI)
    expect(req.target).toBe('src/foo.ts')
    expect(req.target).not.toContain('@@')
    expect(req.target).not.toContain('+')
  })
})

describe('CodexPatterns.canFire', () => {
  it('is true for a fully rendered exec prompt', () => {
    expect(patterns.canFire(EXEC_UI)).toBe(true)
  })

  it('is true for the REAL live 0.151.0 exec prompt', () => {
    expect(patterns.canFire(EXEC_UI_0151)).toBe(true)
  })

  it('is true for a fully rendered apply_patch prompt', () => {
    expect(patterns.canFire(APPLY_PATCH_UI)).toBe(true)
    expect(patterns.canFire(APPLY_PATCH_MULTI)).toBe(true)
  })

  it('is false when the confirm footer has not rendered yet', () => {
    const partial = 'Would you like to run the following command?\n\n  $ npm run build'
    expect(patterns.canFire(partial)).toBe(false)
  })

  it('is false when only the confirm footer is present without a known UI', () => {
    expect(patterns.canFire('Press enter to confirm or esc to cancel')).toBe(false)
  })

  it('is false for unrelated content', () => {
    expect(patterns.canFire(UNRELATED)).toBe(false)
  })
})

describe('CodexAdapter.getApprovalKeys', () => {
  it('defaults to yes=y / no=Escape / yesRemember=p (exec-style) with no content', () => {
    expect(adapter.getApprovalKeys()).toEqual({
      yes: { keys: 'y', sendEnter: false },
      yesRemember: { keys: 'p', sendEnter: false },
      no: { keys: 'Escape', sendEnter: false }
    })
  })

  it('uses yesRemember=p for an exec prompt', () => {
    const keys = adapter.getApprovalKeys(EXEC_UI)
    expect(keys.yesRemember).toEqual({ keys: 'p', sendEnter: false })
    expect(keys.yes).toEqual({ keys: 'y', sendEnter: false })
    expect(keys.no).toEqual({ keys: 'Escape', sendEnter: false })
  })

  it('resolves y/p/Escape for the REAL live 0.151.0 exec prompt', () => {
    const keys = adapter.getApprovalKeys(EXEC_UI_0151)
    expect(keys.yes).toEqual({ keys: 'y', sendEnter: false })
    expect(keys.yesRemember).toEqual({ keys: 'p', sendEnter: false })
    expect(keys.no).toEqual({ keys: 'Escape', sendEnter: false })
  })

  it('uses yesRemember=a for an apply_patch prompt', () => {
    const keys = adapter.getApprovalKeys(APPLY_PATCH_UI)
    expect(keys.yesRemember).toEqual({ keys: 'a', sendEnter: false })
    expect(keys.yes).toEqual({ keys: 'y', sendEnter: false })
    expect(keys.no).toEqual({ keys: 'Escape', sendEnter: false })
  })

  it('never sets sendEnter on any key', () => {
    for (const fixture of [undefined, EXEC_UI, APPLY_PATCH_UI, APPLY_PATCH_MULTI]) {
      const keys = adapter.getApprovalKeys(fixture as any)
      expect(keys.yes.sendEnter).toBe(false)
      expect(keys.no.sendEnter).toBe(false)
      expect(keys.yesRemember!.sendEnter).toBe(false)
    }
  })
})
