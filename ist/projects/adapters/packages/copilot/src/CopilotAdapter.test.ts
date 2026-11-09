/**
 * CopilotAdapter tests (@github/copilot v1.0.76).
 *
 * Covers:
 *   - buildCommand (resume / model / extraArgs)
 *   - getSessionIdArg / supportsFeature / getDisplayConfig
 *   - getApprovalKeys (3-option select fallback + Y/N variant)
 *   - CopilotExtendedPatterns.extractPermissionRequest / canFire / delegation
 *   - auto-registration via index.ts side-effect
 *
 * Fixtures use the MEASURED approval-box labels ("Execute shell command",
 * "Allow once" / "Always allow" / "Deny"). See plan §1.6.
 */
import { describe, it, expect } from 'vitest'
import { CopilotAdapter } from './CopilotAdapter'
import type { IExtendedPatternProvider } from '@ist/adapters-core'

// ── Measured fixture: Copilot approval box (execute) ──
const EXEC_BOX = [
  'Execute shell command',
  'echo hi > approve_test.txt',
  '> Allow once',
  '  Always allow',
  '  Deny',
  'Enter to select · Esc to cancel'
].join('\n')

const YN_BOX = ['Proceed with this action?', 'Enter to select · Y / N'].join('\n')

const UNRELATED = 'Thinking...\nWorking\nsome tool output\nEsc to cancel'

// ── LIVE-MEASURED fixture (v1.0.76): the REAL approval box, incl. the top nav
// bar and nested command box, to prove target extraction ignores the nav bar
// and intention title and picks the nested command. ──
const LIVE_BOX = [
  '  Session   Issues   Pull requests   Gists',
  '╭───────────────────────────────────────────╮',
  '│ Remove the specified temporary path (safe; under /tmp)      │',
  '│ ─────────────────────────────────────────── │',
  '│ ╭───────────────────────────────────────╮ │',
  '│ │ rm -rf /tmp/smon-nonexistent-probe-xyz │ │',
  '│ ╰───────────────────────────────────────╯ │',
  '│                                             │',
  '│ Do you want to run this command?            │',
  '│ ❯ 1. Yes                                    │',
  "│   2. Yes, and don't ask again for `rm` in this repo (~/manager24/.../smon-cli) │",
  '│   3. No, and tell Copilot what to do differently (Esc to stop) │',
  '│ ↑/↓ to navigate · enter to select · esc to cancel │',
  '╰───────────────────────────────────────────╯'
].join('\n')

const adapter = new CopilotAdapter()
const patterns = adapter.getStatusPatternProvider() as IExtendedPatternProvider

describe('CopilotAdapter identity & display', () => {
  it('exposes type / displayName / command', () => {
    expect(adapter.type).toBe('copilot')
    expect(adapter.displayName).toBe('GitHub Copilot')
    expect(adapter.command).toBe('copilot')
  })

  it('has the agreed displayConfig (❖ / cyan / Copilot)', () => {
    expect(adapter.getDisplayConfig()).toEqual({
      icon: '❖',
      statusBarColor: 'cyan',
      statusBarLabel: 'Copilot'
    })
  })
})

describe('CopilotAdapter features', () => {
  it('supports session-id, model-selection, mcp, hooks, permissions', () => {
    for (const f of ['session-id', 'model-selection', 'mcp', 'hooks', 'permissions'] as const) {
      expect(adapter.supportsFeature(f)).toBe(true)
    }
  })

  it('does NOT advertise system-prompt (file-based instructions instead)', () => {
    expect(adapter.supportsFeature('system-prompt')).toBe(false)
  })

  it('uses --session-id as the session id arg', () => {
    expect(adapter.getSessionIdArg()).toBe('--session-id')
  })
})

describe('CopilotAdapter.buildCommand', () => {
  it('builds the bare command with no options', () => {
    expect(adapter.buildCommand({})).toBe('copilot')
  })

  it('adds --session-id <id> when a sessionId is given', () => {
    expect(adapter.buildCommand({ sessionId: 'abc123' })).toBe('copilot --session-id abc123')
  })

  it('adds --model <model> via forward-compat option', () => {
    const cmd = adapter.buildCommand({ model: 'gpt-5' } as any)
    expect(cmd).toBe('copilot --model gpt-5')
  })

  it('appends extraArgs (e.g. --allow-all-tools -p)', () => {
    const cmd = adapter.buildCommand({ extraArgs: ['--allow-all-tools', '-p', 'hi'] })
    expect(cmd).toBe('copilot --allow-all-tools -p hi')
  })

  it('combines session-id + model + extraArgs in order', () => {
    const cmd = adapter.buildCommand({
      sessionId: 'sess1',
      extraArgs: ['--yolo']
    } as any)
    expect(cmd).toBe('copilot --session-id sess1 --yolo')
  })
})

describe('CopilotAdapter.getApprovalKeys', () => {
  it('returns the 3-option select fallback with no content', () => {
    expect(adapter.getApprovalKeys()).toEqual({
      yes: { keys: 'Enter', sendEnter: false },
      no: { keys: 'Escape', sendEnter: false }
    })
  })

  it('returns the 3-option select map for the measured approval box', () => {
    const keys = adapter.getApprovalKeys(EXEC_BOX)
    expect(keys.yes).toEqual({ keys: 'Enter', sendEnter: false })
    expect(keys.yesRemember).toBeUndefined()
    expect(keys.no).toEqual({ keys: 'Escape', sendEnter: false })
  })

  it('switches to literal y / n for the binary Y/N variant', () => {
    const keys = adapter.getApprovalKeys(YN_BOX)
    expect(keys.yes).toEqual({ keys: 'y', sendEnter: false })
    expect(keys.no).toEqual({ keys: 'n', sendEnter: false })
  })
})

describe('CopilotExtendedPatterns.extractPermissionRequest', () => {
  it('extracts { kind:execute, target } from the approval box', () => {
    expect(patterns.extractPermissionRequest!(EXEC_BOX)).toEqual({
      kind: 'execute',
      target: 'echo hi > approve_test.txt'
    })
  })

  it('returns null for unrelated content', () => {
    expect(patterns.extractPermissionRequest!(UNRELATED)).toBeNull()
  })

  it('never exposes raw box/option text — only the normalized target', () => {
    const req = patterns.extractPermissionRequest!(EXEC_BOX)!
    expect(req.target).toBe('echo hi > approve_test.txt')
    expect(req.target).not.toContain('Allow once')
    expect(req.target).not.toContain('Execute shell command')
  })
})

describe('CopilotExtendedPatterns.canFire', () => {
  it('is true when the "Allow once" option is rendered', () => {
    expect(patterns.canFire!(EXEC_BOX)).toBe(true)
  })

  it('is false for unrelated content', () => {
    expect(patterns.canFire!(UNRELATED)).toBe(false)
  })
})

describe('LIVE-MEASURED approval box (v1.0.76 — authoritative)', () => {
  it('canFire is true on the live "Do you want to run this command?" box', () => {
    expect(patterns.canFire!(LIVE_BOX)).toBe(true)
  })

  it('extracts { kind:execute, target:<command> } — the nested-box command', () => {
    expect(patterns.extractPermissionRequest!(LIVE_BOX)).toEqual({
      kind: 'execute',
      target: 'rm -rf /tmp/smon-nonexistent-probe-xyz'
    })
  })

  it('target ignores the nav bar, intention title, and header line', () => {
    const req = patterns.extractPermissionRequest!(LIVE_BOX)!
    expect(req.target).toBe('rm -rf /tmp/smon-nonexistent-probe-xyz')
    expect(req.target).not.toMatch(/Session|Issues|Pull requests/)
    expect(req.target).not.toMatch(/Remove the specified/)
    expect(req.target).not.toMatch(/Do you want/)
  })

  it('getApprovalKeys → Enter / Escape, no yesRemember (numbered ❯ select)', () => {
    const keys = adapter.getApprovalKeys(LIVE_BOX)
    expect(keys.yes).toEqual({ keys: 'Enter', sendEnter: false })
    expect(keys.yesRemember).toBeUndefined()
    expect(keys.no).toEqual({ keys: 'Escape', sendEnter: false })
  })
})

describe('CopilotExtendedPatterns delegation', () => {
  it('delegates base methods (cliType, getPatterns, isThinking)', () => {
    expect(patterns.cliType).toBe('copilot')
    expect(Array.isArray(patterns.getPatterns())).toBe(true)
    expect(patterns.isThinking('Thinking...\nEsc to cancel')).toBe(true)
  })

  it('delegates detectDetail (always null — remove-detail refactor)', () => {
    // patterns-copilot follows codex/gemini: detail detection removed → null.
    // The busy signal is carried by isThinking/isToolRunning instead.
    expect(patterns.detectDetail('Working\n$ ls\nEsc to cancel')).toBeNull()
    expect(patterns.isToolRunning('Working\n$ ls\nEsc to cancel')).toBe(true)
  })
})

describe('auto-registration (index side-effect)', () => {
  it('registers the copilot adapter in AdapterRegistry on import', async () => {
    const { AdapterRegistry } = await import('@ist/adapters-core')
    await import('./index')
    expect(AdapterRegistry.has('copilot')).toBe(true)
    expect(AdapterRegistry.get('copilot').type).toBe('copilot')
  })
})
