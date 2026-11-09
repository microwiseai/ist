import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { Approver, type NotificationSender } from '../approver.js'
import type { ApprovalStrategy } from '@ist/sbot'

vi.mock('../actions.js', () => ({
  approveSession: vi.fn(() => true),
  rejectSession: vi.fn(() => true),
}))

// smon-core 0.4.2 ApprovalHandler.describeTarget(session, screen): the FULL
// target the gate judges (live state judgmentTarget, 'sbot judging 5m+' notice).

const RULE = '─'.repeat(80)
const SEP = '╌'.repeat(80)

function bashDialog(body: string[], title = 'Run it'): string {
  return [
    '● Working on it.',
    '',
    RULE,
    ' Bash command',
    ` ${title}`,
    SEP,
    ...body,
    SEP,
    ' This command requires approval',
    '',
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    '   2. No',
    '',
    ' Esc to cancel · Tab to amend',
  ].join('\n')
}

const silent = (): NotificationSender => ({ notify: vi.fn(), log: vi.fn() })
const escalatingBot: ApprovalStrategy = { name: 'bot', decide: vi.fn(async () => ({ decision: 'escalate' as const, reason: 'test' })) }

describe('Approver.describeTarget', () => {
  it('returns the whole command of a simple Bash prompt', () => {
    const a = new Approver({ notifier: silent() })
    expect(a.describeTarget('w', bashDialog([' git status --short']))).toBe('git status --short')
  })

  it('never shortens a long command (well past any 120/200-char notice cap)', () => {
    const long = `node scripts/check.js ${Array.from({ length: 40 }, (_, i) => `--opt${i}=value${i}`).join(' ')}`
    expect(long.length).toBeGreaterThan(400)
    const a = new Approver({ notifier: silent() })
    expect(a.describeTarget('w', bashDialog([` ${long}`]))).toBe(long)
  })

  it('returns the URL of a Fetch prompt (real dialog, 2026-10-10)', () => {
    const lines = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fetch-1010', 'edu-mgr-r-mcp-20261010-085847-038.txt'), 'utf-8').split('\n')
    const scr = lines.slice(lines.findIndex((l) => /^─+ screen: /.test(l)) + 1).join('\n')
    const a = new Approver({ notifier: silent() })
    expect(a.describeTarget('w', scr)).toBe('https://openai.com/index/chatgpt-plugins/')
  })

  it('null when there is no prompt / the input box is idle / the prompt is unparseable', () => {
    const a = new Approver({ notifier: silent() })
    expect(a.describeTarget('w', '● All done.\n\n' + RULE + '\n> \n' + RULE + '\n  ? for shortcuts')).toBeNull()
    expect(a.describeTarget('w', '')).toBeNull()
    expect(a.describeTarget('w', [RULE, ' Something odd', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No'].join('\n'))).toBeNull()
  })

  it('has no side effects: no log/notify, and the gate afterwards behaves as without it', async () => {
    const notifier = silent()
    const a = new Approver({ notifier, botStrategy: escalatingBot })
    const scr = bashDialog([' frobnicate --xyz'])
    for (let i = 0; i < 3; i++) a.describeTarget('w', scr)
    expect(notifier.log).not.toHaveBeenCalled()
    expect(notifier.notify).not.toHaveBeenCalled()
    const r = await a.handlePermission('w', scr, { consecutiveApproves: 0 })
    expect(r.action).toBe('escalated')
  })

  it('matches the gate target exactly on every 2026-10-10 escalation screen', async () => {
    const DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'escalations-1010')
    const names = readdirSync(DIR).filter((n) => n.endsWith('.txt'))
    let compared = 0
    for (const name of names) {
      const lines = readFileSync(join(DIR, name), 'utf-8').split('\n')
      const si = lines.findIndex((l) => /^─+ screen: /.test(l))
      const ei = lines.findIndex((l, i) => i > si && /^─{10,}$/.test(l))
      const scr = lines.slice(si + 1, ei < 0 ? undefined : ei).join('\n')
      const logs: string[] = []
      const a = new Approver({ notifier: { notify: vi.fn(), log: (m: string) => logs.push(m) }, botStrategy: escalatingBot })
      const described = a.describeTarget('w', scr)
      expect(logs, name).toEqual([])
      await a.handlePermission('w', scr, { consecutiveApproves: 0 })
      const sig = logs.map((l) => /requestSig=w:[^:]+:[^:]+:([\s\S]*)$/.exec(l)?.[1]).find((t) => t !== undefined)
      if (sig === undefined || sig === 'unknown') { // no target → the gate's sig says 'unknown'
        expect(described, name).toBeNull()
        continue
      }
      expect(described, name).toBe(sig)
      compared++
    }
    // the recorded screens are notice excerpts; ~2/3 lack a parseable dialog
    // (gate: unparseable → describeTarget null, checked above)
    expect(compared).toBeGreaterThanOrEqual(30)
  })
})


// Compile-time: Approver satisfies smon-core's ApprovalHandler incl. describeTarget.
import type { ApprovalHandler } from '@ist/smon-core'
describe('smon-core ApprovalHandler conformance', () => {
  it('Approver is assignable to ApprovalHandler and exposes describeTarget', () => {
    const h: ApprovalHandler = new Approver({ notifier: silent() })
    expect(typeof h.describeTarget).toBe('function')
  })
})
