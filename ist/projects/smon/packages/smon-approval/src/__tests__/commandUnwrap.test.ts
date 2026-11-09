import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { unwrapCommand, acceptUnwrap } from '../commandUnwrap.js'
import { evaluateTierD } from '../deterministicGate.js'
import { AutoApproveRules } from '../autoApproveRules.js'

// Live 2026-10-09: 2,969 / 3,625 escalate audits had '\n' in the target, mostly
// the dialog's soft wrap. Fixtures = real escalation files (target + screen).

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'wrap')
function load(name: string): { target: string; screen: string } {
  const lines = readFileSync(join(FIX, name), 'utf-8').split('\n')
  const ti = lines.findIndex((l) => /^target( \[[^\]]*\])?: /.test(l))
  const si = lines.findIndex((l) => /^─+ screen: /.test(l))
  const tl = [lines[ti].replace(/^target( \[[^\]]*\])?: /, '')]
  for (let i = ti + 1; i < si; i++) tl.push(lines[i].replace(/^ {8}/, ''))
  return { target: tl.join('\n'), screen: lines.slice(si + 1).join('\n') }
}
const bash = (t: string) => ({ type: 'bash', action: 'execute', target: t, fullMatch: t } as never)
const rules = new AutoApproveRules(['^cd ', '^git (status|log|diff|show)', '^(ls|cat|grep|rg|head|tail|wc)\\b'])
const gate = (t: string) => evaluateTierD('s', bash(t), { autoApproveRules: rules, unparseableRouting: 'policy' })

describe('real fixtures', () => {
  it('glpkg-mgr-npm 06:58:47 — "…errors.ts\\nsrc/index.ts" is a word wrap → one cat command', () => {
    const { target, screen } = load('glpkg-mgr-npm-20261009-065847-760.txt')
    expect(target).toContain('errors.ts\nsrc/index.ts')
    const u = unwrapCommand(target, screen)
    expect(u.joined).toBe(1)
    expect(u.text).toBe('cd ../repo-metadata && git log --oneline -3 && cat package.json && ls src && cat src/port.ts src/declared-repository.ts src/errors.ts src/index.ts')
    expect(acceptUnwrap(u, (t) => gate(t).outcome)).toBe(true)
    expect(gate(target).outcome).toBe('NO_MATCH') // before: `src/index.ts` judged as its own command
    expect(gate(u.text).outcome).toBe('MATCH')
  })

  it('comp-mgr-legal 02:51:15 — two wraps inside a long grep pipeline are joined', () => {
    const { target, screen } = load('comp-mgr-legal-20261009-025115-135.txt')
    const u = unwrapCommand(target, screen)
    expect(u.joined).toBe(2)
    expect(u.text).not.toContain('\n')
    expect(u.text).toContain('--include=*.ts glpkg distkit skit/packages/skit-cli/src')
  })
})

describe('classification', () => {
  const W = 60
  const rule = '╌'.repeat(W)
  const screenOf = (cmdLines: string[]) => [' Bash command', rule, ...cmdLines.map((l) => ` │ ${l}`), rule, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No'].join('\n')

  it('short line then a new line that would have fit → REAL newline kept', () => {
    const t = 'ls src\ncat a.txt'
    const u = unwrapCommand(t, screenOf(['ls src', 'cat a.txt']))
    expect(u).toMatchObject({ joined: 0, kept: 1, text: t })
  })

  it('a token cut at the pane edge → character wrap, joined without a space', () => {
    const first = 'cat /very/long/' + 'x'.repeat(W - ' │ cat /very/long/'.length)
    const t = `${first}\nyy/file.txt`
    const u = unwrapCommand(t, screenOf([first, 'yy/file.txt']))
    expect(u.joined).toBe(1)
    expect(u.text).toBe(`${first}yy/file.txt`)
  })

  it('unmatched screen → untouched (no guessing)', () => {
    expect(unwrapCommand('a\nb', 'nothing here').joined).toBe(0)
  })

  it('tail guard: a tail that is a command of its own is NOT joined (real newline after a long line)', () => {
    const first = 'grep -rn foo src ' + 'a'.repeat(W - ' │ grep -rn foo src '.length - 2)
    const t = `${first}\nrm -rf ~`
    const u = unwrapCommand(t, screenOf([first, 'rm -rf ~']))
    expect(u.joined).toBe(1) // the width test alone would join it…
    expect(acceptUnwrap(u, (x) => gate(x).outcome)).toBe(false) // …the tail is DENY on its own → keep raw
    expect(gate(t).outcome).toBe('DENY')
    const t2 = `${first}\nls src`
    expect(acceptUnwrap(unwrapCommand(t2, screenOf([first, 'ls src'])), (x) => gate(x).outcome)).toBe(false) // MATCH alone → ambiguous
  })
})

vi.mock('../actions.js', () => ({
  approveSession: vi.fn(() => true),
  approveWithKey: vi.fn(() => true),
  rejectSession: vi.fn(() => true),
  captureSession: vi.fn(() => null),
}))

describe('Approver uses the unwrapped command', () => {
  it('glpkg-mgr-npm fixture is auto-approved by the rules (was escalated)', async () => {
    const { Approver } = await import('../approver.js')
    const { approveSession } = await import('../actions.js')
    const { screen } = load('glpkg-mgr-npm-20261009-065847-760.txt')
    const a = new Approver({ notifier: { notify: vi.fn(), log: vi.fn() }, entryLevel: 'gate-only', autoApproveRules: rules })
    const r = await a.handlePermission('glpkg-mgr-npm', screen, { consecutiveApproves: 0 })
    expect(r.action).toBe('approved')
    expect(approveSession).toHaveBeenCalledTimes(1)
  })
})
