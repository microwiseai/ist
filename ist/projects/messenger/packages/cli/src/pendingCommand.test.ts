import { describe, it, expect } from 'vitest'
import { parseDialog } from '@ist/messenger-status'
import { runPending, selectSessions, parsePendingArgs, type PendingIo } from './pendingCommand.js'
import { PUBLISH_DIALOG } from './screens.test.fixture.js'

const IDLE = `> done\n${'─'.repeat(40)}\n❯ \n${'─'.repeat(40)}\n  ? for shortcuts\n`

function io(screens: Record<string, string | Error>): PendingIo {
  return {
    listSessions: async () => Object.keys(screens),
    capture: async (s) => { const v = screens[s]; if (v instanceof Error) throw v; return v },
    parseDialog,
  }
}

describe('imessenger pending', () => {
  it('lists ist-- sessions with an open dialog; others counted', async () => {
    const r = await runPending([], io({ 'ist--a': PUBLISH_DIALOG, 'ist--b': IDLE, 'other': PUBLISH_DIALOG }))
    expect(r.code).toBe(0)
    const text = r.out.join('\n')
    expect(text).toMatch(/^a {2}command/m)
    expect(text).toContain('glpkg publish')
    expect(r.out.at(-1)).toBe('1 pending / 2 scanned')
  })

  it('--json → one parseable line; unreadable sessions listed', async () => {
    const r = await runPending(['--json'], io({ 'ist--a': PUBLISH_DIALOG, 'ist--c': new Error('gone') }))
    const o = JSON.parse(r.out[0])
    expect(o.scanned).toBe(2)
    expect(o.unreadable).toEqual(['c'])
    expect(o.pending[0]).toMatchObject({ session: 'a', tmuxSession: 'ist--a', dialog: { kind: 'command' } })
  })

  it('--exit-code → 3 pending, 0 nothing pending; usage error 1 (never shared)', async () => {
    expect((await runPending(['--exit-code'], io({ 'ist--a': PUBLISH_DIALOG }))).code).toBe(3)
    expect((await runPending(['--exit-code'], io({ 'ist--a': PUBLISH_DIALOG, 'ist--b': new Error('x') }))).code).toBe(3)
    expect((await runPending(['--exit-code'], io({ 'ist--a': IDLE }))).code).toBe(0)
    expect((await runPending(['--bad'], io({}))).code).toBe(1)
  })

  it('every session unreadable → exit 2 (also without --exit-code), message on stderr', async () => {
    const r = await runPending([], io({ 'ist--a': new Error('x'), 'ist--b': new Error('y') }))
    expect(r.code).toBe(2)
    expect(r.err.join('\n')).toContain('Could not read 2 of 2')
  })

  it('--exit-code: nothing pending but some unreadable → 2; without it → 0', async () => {
    const screens = { 'ist--a': IDLE, 'ist--b': new Error('x') }
    expect((await runPending(['--exit-code'], io(screens))).code).toBe(2)
    expect((await runPending([], io(screens))).code).toBe(0)
  })

  it('no sessions at all → 0 (nothing to read is not a read failure)', async () => {
    expect((await runPending(['--exit-code'], io({}))).code).toBe(0)
  })

  it('patterns match the name with or without ist--, * = any run', () => {
    const all = ['ist--msg-mgr', 'ist--msg-mgr-cli', 'ist--win-dev', 'plain']
    expect(selectSessions(all, ['msg-mgr*'])).toEqual(['ist--msg-mgr', 'ist--msg-mgr-cli'])
    expect(selectSessions(all, ['ist--win-dev'])).toEqual(['ist--win-dev'])
    expect(selectSessions(all, ['plain'])).toEqual(['plain'])
  })

  it('unknown option → usage error', () => {
    expect(parsePendingArgs(['--nope'])).toHaveProperty('error')
  })
})
