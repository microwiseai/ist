import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PromptCaptureStore, PromptCapturer, readPromptRecords, aggregatePromptStats } from '@ist/smon-core'
import { parseSince, renderPromptStats, renderPromptShow, registerPromptsCommand } from '../cli/prompts.js'
import { Command } from 'commander'

const BASH = (cmd: string) => `● Bash(${cmd})
────────────────────────────────────────
 Bash command
   ${cmd}
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for ${cmd.split(' ')[0]} commands
   3. No
 Esc to cancel · Tab to amend`

const CODEX = `Would you like to run the following command?
  $ git status
› 1. Yes, proceed (y)
  2. Yes, and don't ask again for this command (p)
  3. No, and tell Codex what to do differently (esc)
Press enter to confirm or esc to cancel`

let dir: string
let bashSig = ''

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'smon-prompts-cli-'))
  let t = Date.parse('2026-09-20T10:00:00Z')
  const now = () => new Date(t)
  const store = new PromptCaptureStore({ dir, now })
  let n = 0
  const c = new PromptCapturer({ store, manager: 'mgr', now, idGen: () => `id${++n}`, enrich: async (sess) => ({ cliType: sess === 'w3' ? 'codex' : 'claude', profile: 'tda-worker' }) })
  const a = c.onWaiting('w1', BASH('npm run build'), 'prompt')
  c.onDecision('w1', a, { action: 'escalated', reason: 'NO_MATCH', severity: 'manual' })
  t = Date.parse('2026-09-26T09:00:00Z')
  const b = c.onWaiting('w2', BASH('git push origin main'), 'prompt')
  c.onDecision('w2', b, { action: 'approved', reason: 'Tier D allow' })
  c.onWaiting('w3', CODEX, 'prompt')
  await store.flush()
  bashSig = (readPromptRecords(dir).find((r) => r.kind === 'capture') as any).signature
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('parseSince', () => {
  const now = new Date('2026-09-26T12:00:00Z')
  it('relative + absolute', () => {
    expect(parseSince('24h', now)!.sinceTs).toBe('2026-09-25T12:00:00.000Z')
    expect(parseSince('7d', now)!.sinceTs).toBe('2026-09-19T12:00:00.000Z')
    expect(parseSince('2026-09-01', now)!.sinceDay).toBe('2026-09-01')
    expect(parseSince('nope', now)).toBeNull()
    expect(parseSince(undefined, now)).toBeNull()
  })
})

describe('renderPromptStats', () => {
  it('groups by signature with cli distribution, actions and an example', () => {
    const out = renderPromptStats(aggregatePromptStats(readPromptRecords(dir)))
    expect(out).toMatch(/Prompt captures: 3 \(all\) — 2 signature\(s\)/)
    expect(out).toContain('cliType: claude:2 codex:1')
    const first = out.split('\n').find((l) => l.includes(bashSig))!
    expect(first).toMatch(/^\s+2\s/)
    expect(first).toContain('actions approved:1 escalated:1')
    expect(out).toContain('│  Bash command')
  })

  it('--cli and --since filters', () => {
    expect(renderPromptStats(aggregatePromptStats(readPromptRecords(dir), { cliType: 'codex' }), { cli: 'codex' })).toMatch(/Prompt captures: 1 /)
    const since = parseSince('2026-09-25')
    expect(renderPromptStats(aggregatePromptStats(readPromptRecords(dir, since!.sinceDay), { sinceTs: since!.sinceTs }), { since })).toMatch(/Prompt captures: 2 /)
  })

  it('empty dir', () => {
    expect(renderPromptStats(aggregatePromptStats([]))).toMatch(/Prompt captures: 0/)
  })
})

describe('renderPromptShow', () => {
  it('lists examples newest first with decisions (prefix match)', () => {
    const out = renderPromptShow(readPromptRecords(dir), bashSig.slice(0, 6))
    expect(out).toContain(`Signature ${bashSig} — 2 capture(s)`)
    expect(out).toContain('T:Bash command')
    expect(out.indexOf('session=w2')).toBeLessThan(out.indexOf('session=w1'))
    expect(out).toContain('→ escalated: NO_MATCH [manual]')
    expect(out).toContain('→ approved: Tier D allow')
    expect(out).toContain('profile=tda-worker')
    expect(out).not.toContain('raw tail:')
    expect(renderPromptShow(readPromptRecords(dir), bashSig, { raw: true })).toContain('not stored')
  })

  it('unknown signature', () => {
    expect(renderPromptShow(readPromptRecords(dir), 'ffffff')).toMatch(/No captures/)
  })
})

describe('smon prompts (commander)', () => {
  it('stats --dir --json prints aggregate JSON', async () => {
    const logs: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((m: any) => { logs.push(String(m)) })
    const program = new Command()
    registerPromptsCommand(program)
    await program.parseAsync(['node', 'smon', 'prompts', 'stats', '--dir', dir, '--json'])
    spy.mockRestore()
    const parsed = JSON.parse(logs.join('\n'))
    expect(parsed.total).toBe(3)
    expect(parsed.signatures[0].signature).toBe(bashSig)
  })
})
