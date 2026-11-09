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

import { remoteWriteScan, maskDataQuotes } from '../segmentCommand.js'
import { evaluateTierD } from '../deterministicGate.js'
import { promptOnlyInToolOutput } from '../screenState.js'
import { Approver } from '../approver.js'
import { approveSession } from '../actions.js'

const DIR = dirname(fileURLToPath(import.meta.url))
function load(dir: string, name: string): { target: string; screen: string } {
  const lines = readFileSync(join(DIR, 'fixtures', dir, name), 'utf-8').split('\n')
  const ti = lines.findIndex((l) => /^target( \[[^\]]*\])?: /.test(l))
  const si = lines.findIndex((l) => /^─+ screen: /.test(l))
  const tl = ti >= 0 ? [lines[ti].replace(/^target( \[[^\]]*\])?: /, '')] : []
  if (ti >= 0) for (let i = ti + 1; i < si; i++) tl.push(lines[i].replace(/^ {8}/, ''))
  return { target: tl.join('\n'), screen: lines.slice(si + 1).join('\n') }
}

// (1) general-mgr 2026-10-09 (2×, e.g. smon-mgr 10:23:16): an approval MESSAGE
// mentioning 'glpkg publish' → tierD:deny:remote-write:glpkg publish(unparseable).
describe('(1) remote-write scan: quoted message / commit text is data', () => {
  it('real fixture smon-mgr 10:23:16 (sbot-flagged truncated → unparseable path) is no longer DENY', () => {
    const { target } = load('toolout', 'smon-mgr-20261009-102316-887.txt')
    expect(target).toContain('bare glpkg publish')
    const req = { type: 'bash', action: 'execute', target, fullMatch: target, truncated: true } as never
    const v = evaluateTierD('smon-mgr', req, { unparseableRouting: 'policy' })
    expect(v.outcome).not.toBe('DENY')
    expect(v.reason).not.toContain('remote-write')
  })

  it.each<[string, string | null]>([
    ['imessenger send w "[publish 승인] bare glpkg publish 후 회신" --no-wait', null],
    ["imessenger send w 'git push 해도 됨'", null],
    ['git commit -m "release: npm publish later" && echo ok', null],
    ['echo "next: glpkg publish"; ls', null],
    // still caught
    ['imessenger send w "x"; glpkg publish', 'glpkg publish'],
    ['git commit -m "x" && git push', 'git push'],
    ['echo "$(git push origin main)"', 'git push'],
    ['bash -c "glpkg publish"', 'glpkg publish'],
    ["ssh host 'npm publish'", 'npm publish'],
    ['imessenger send w "a" `git push`', 'git push'],
  ])('%s → %s', (t, want) => {
    expect(remoteWriteScan(t)).toBe(want)
  })

  it('masking keeps length and newlines', () => {
    const t = 'imessenger send w "a\nglpkg publish"'
    const m = maskDataQuotes(t)
    expect(m.length).toBe(t.length)
    expect(m.split('\n').length).toBe(2)
  })
})

// (2) smon-mgr 10:28:17 / 10:28:46: the worker's "Do you want to proceed? ❯ 1. Yes"
// printed by esc.sh inside the manager's tool OUTPUT was taken as the manager's prompt.
describe('(2) prompt text inside tool output is not a pending prompt', () => {
  it.each(['smon-mgr-20261009-102846-828.txt', 'smon-mgr-20261009-102817-117.txt'])('%s → tool output only', (f) => {
    expect(promptOnlyInToolOutput(load('toolout', f).screen)).toBe(true)
  })

  it('a real dialog is still a prompt, also when tool output above mentions one', () => {
    const real = load('wrap', 'glpkg-mgr-npm-20261009-065847-760.txt').screen
    expect(promptOnlyInToolOutput(real)).toBe(false)
    const mixed = ['● Bash(esc.sh)', '  ⎿  ## a-cli', '      Do you want to proceed?', '      ❯ 1. Yes', '', real].join('\n')
    expect(promptOnlyInToolOutput(mixed)).toBe(false)
  })

  it('screens without ⎿ are unaffected', () => {
    expect(promptOnlyInToolOutput('Allow command?\n▌ $ npm test\n▌ [y] Yes  [n] No')).toBe(false)
    expect(promptOnlyInToolOutput('just output')).toBe(false)
  })

  it.each(['smon-mgr-20261009-102846-828.txt', 'smon-mgr-20261009-102817-117.txt'])('Approver: %s → skipped, no key, no escalation', async (f) => {
    vi.mocked(approveSession).mockClear()
    const a = new Approver({ notifier: { notify: vi.fn(), log: vi.fn() }, entryLevel: 'gate-then-bot' })
    const r = await a.handlePermission('smon-mgr', load('toolout', f).screen, { consecutiveApproves: 0 })
    expect(r).toMatchObject({ action: 'skipped', reason: 'prompt-text-in-tool-output' })
    expect(r.notice).toBeUndefined()
    expect(approveSession).not.toHaveBeenCalled()
  })
})
