/**
 * Real screens captured from @github/copilot 1.0.105 (win-copilot-poc §5, 2026-11-04).
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { CopilotAdapter } from './CopilotAdapter'

const fx = (n: string) => fs.readFileSync(path.join(__dirname, '__fixtures__', n), 'utf8')
const TRUST = fx('trust-1.0.105.txt')
const CREATE = fx('create-file-1.0.105.txt')
const RM3 = fx('rm-3opt-linux-1.0.105.txt')
const RM2_WIN = fx('rm-2opt-win-1.0.105.txt')

const adapter = new CopilotAdapter()
const p = adapter.getStatusPatternProvider() as any

describe('startup: Confirm folder trust', () => {
  const handlers = adapter.getStartupPromptHandlers()
  it('one handler, Enter only (row 1 "Yes", never "remember")', () => {
    expect(handlers).toHaveLength(1)
    expect(handlers[0].response).toBe('')
  })
  it('matches the real trust box', () => {
    expect(handlers[0].pattern.test(TRUST)).toBe(true)
  })
  it('does not match before the options are painted', () => {
    const header = TRUST.split('\n').filter((l) => !/1\. Yes|2\. Yes|3\. No/.test(l)).join('\n')
    expect(handlers[0].pattern.test(header)).toBe(false)
  })
  it('does not match approval boxes', () => {
    for (const f of [CREATE, RM3, RM2_WIN]) expect(handlers[0].pattern.test(f)).toBe(false)
  })
  it('trust box is not an approval prompt (no auto-approve misfire)', () => {
    expect(p.canFire(TRUST)).toBe(false)
  })
})

describe('approval: file create box', () => {
  it('canFire', () => {
    expect(p.canFire(CREATE)).toBe(true)
  })
  it('kind=write, target = full wrapped path (not the tab bar)', () => {
    expect(p.extractPermissionRequest(CREATE)).toEqual({
      kind: 'write',
      target:
        '/tmp/claude-1000/-home-crimson-manager24-workspace-center-integrated-session-tools-experimental-win-dev-packages-win-copilot-poc/e73478a4-8d58-4f06-8b75-3e44f7dec568/scratchpad/cp-ws4/d.txt'
    })
  })
  it('canFire false while the options are not painted yet', () => {
    const partial = CREATE.split('\n').filter((l) => !/\d\. (Yes|No)/.test(l)).join('\n')
    expect(p.canFire(partial)).toBe(false)
  })
})

describe('approval: shell boxes (3 rows Linux / 2 rows Windows PowerShell)', () => {
  it('Linux rm box: execute + command', () => {
    expect(p.canFire(RM3)).toBe(true)
    expect(p.extractPermissionRequest(RM3)).toEqual({ kind: 'execute', target: 'rm c.txt' })
  })
  it('Windows 2-option box: execute + command', () => {
    expect(p.canFire(RM2_WIN)).toBe(true)
    expect(p.extractPermissionRequest(RM2_WIN)).toEqual({
      kind: 'execute',
      target: 'Set-Content c.txt gamma; Remove-Item b.txt'
    })
  })
  it('keys never include yesRemember (Down would hit "No" on 2-row boxes)', () => {
    for (const f of [RM3, RM2_WIN, CREATE, undefined]) {
      const k = adapter.getApprovalKeys(f)
      expect(k.yesRemember).toBeUndefined()
      expect(k.yes).toEqual({ keys: 'Enter', sendEnter: false })
      expect(k.no).toEqual({ keys: 'Escape', sendEnter: false })
    }
  })
})
