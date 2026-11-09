import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

vi.mock('../actions.js', () => ({
  approveSession: vi.fn(() => true),
  approveWithKey: vi.fn(() => true),
  rejectSession: vi.fn(() => true),
  captureSession: vi.fn(() => null),
}))

import { promptOnlyInToolOutput, idleInputBoxAtBottom } from '../screenState.js'
import { Approver } from '../approver.js'
import { approveSession } from '../actions.js'

// smon-mgr 2026-10-09: tool output (esc.sh printing a worker's dialog) and a
// results table (│├┼ borders) were taken as smon-mgr's own permission dialog.
// A key there types '1' into the input box (11:04:37 shows a stray "❯ 1").

const DIR = dirname(fileURLToPath(import.meta.url))
const screenOf = (sub: string, f: string) => {
  const l = readFileSync(join(DIR, 'fixtures', sub, f), 'utf-8').split('\n')
  return l.slice(l.findIndex((x) => /^─+ screen: /.test(x)) + 1).join('\n')
}

const FALSE_SCREENS = [
  'smon-mgr-20261009-102817-117.txt',
  'smon-mgr-20261009-102846-828.txt',
  'smon-mgr-20261009-112212-522.txt',
  'smon-mgr-20261009-112548-214.txt',
  'smon-mgr-20261009-112817-582.txt', // results table + esc.sh output
  'smon-mgr-20261009-032624-377.txt', // idle input box, "Do you want to proceed" only in a grep pattern
  'smon-mgr-20261009-110437-965.txt', // esc.sh output tail
]

describe('screens with no own permission dialog', () => {
  it.each(FALSE_SCREENS)('%s → not a pending prompt (⎿ tool output or idle input box)', (f) => {
    const s = screenOf('toolout', f)
    expect(promptOnlyInToolOutput(s) || idleInputBoxAtBottom(s)).toBe(true)
  })

  it.each(FALSE_SCREENS)('Approver: %s → skipped, no key, no escalation', async (f) => {
    vi.mocked(approveSession).mockClear()
    const a = new Approver({ notifier: { notify: vi.fn(), log: vi.fn() }, entryLevel: 'gate-then-bot' })
    const r = await a.handlePermission('smon-mgr', screenOf('toolout', f), { consecutiveApproves: 0 })
    expect(r.action).toBe('skipped')
    expect(['prompt-text-in-tool-output', 'no-dialog-input-box-idle']).toContain(r.reason)
    expect(r.notice).toBeUndefined()
    expect(approveSession).not.toHaveBeenCalled()
  })

  it('a real dialog (prompt box + numbered options + Esc to cancel footer) is still a prompt', () => {
    const real = screenOf('wrap', 'glpkg-mgr-npm-20261009-065847-760.txt')
    expect(promptOnlyInToolOutput(real)).toBe(false)
    expect(idleInputBoxAtBottom(real)).toBe(false)
  })

  it('an empty input line ABOVE a real dialog does not hide it', () => {
    const real = screenOf('wrap', 'glpkg-mgr-npm-20261009-065847-760.txt')
    expect(idleInputBoxAtBottom(`❯\n${real}`)).toBe(false)
  })
})
