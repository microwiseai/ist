/**
 * Windows (ConPTY) path, on any OS: platform forced to win32, supervisor = a fake module.
 *   - name mapping: user `m1` ↔ supervisor `ist--m1` (both directions)
 *   - M10: reads never start the supervisor; supervisor not reachable = no session
 *   - M9: multi-line text is always a bracketed paste
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { TerminalSessionNotFoundError } from '@ist/terminal-backend'
import * as tmux from '../src/tmux.js'

const FAKE = pathToFileURL(join(__dirname, 'fixtures', 'fake-supervisor.mjs')).href

interface FakeSup { up: boolean; sessions: Set<string>; calls: unknown[][] }
const g = globalThis as unknown as { __fakeSup: FakeSup }
g.__fakeSup = { up: false, sessions: new Set(), calls: [] }
const sup = g.__fakeSup

function setUp(): void {
  tmux._setBackendOverridesForTests({ platform: 'win32', conpty: { supervisorModule: FAKE } })
}

beforeEach(() => {
  sup.up = false
  sup.sessions = new Set()
  sup.calls = []
  setUp()
})
afterAll(() => tmux._setBackendOverridesForTests({}))

describe('M10: reads with no supervisor = no session, nothing started', () => {
  it('hasSession → false', async () => {
    expect(await tmux.hasSession('m1')).toBe(false)
  })
  it('listSessions → []', async () => {
    expect(await tmux.listSessions()).toEqual([])
  })
  it('capturePane → TerminalSessionNotFoundError (ist--m1)', async () => {
    const err = await tmux.capturePane('m1').catch((e) => e)
    expect(err).toBeInstanceOf(TerminalSessionNotFoundError)
    expect(err.session).toBe('ist--m1')
  })
  it('each read dials once and gives up: no daemon spawn, no connect-retry loop', async () => {
    await tmux.hasSession('m1')
    await tmux.listSessions()
    await tmux.capturePane('m1').catch(() => {})
    // an auto-start would spawn a daemon and retry connect every 150 ms for up to 10 s
    expect(sup.calls).toEqual([['connect'], ['connect'], ['connect']])
  })
  it('a failed read does not stick: supervisor comes up → next read sees it', async () => {
    expect(await tmux.hasSession('m1')).toBe(false)
    sup.up = true
    sup.sessions.add('ist--m1')
    expect(await tmux.hasSession('m1')).toBe(true)
  })
})

describe('name mapping m1 ↔ ist--m1', () => {
  beforeEach(() => {
    sup.up = true
    sup.sessions.add('ist--m1')
  })
  it('hasSession resolves both the user and the full name', async () => {
    expect(await tmux.hasSession('m1')).toBe(true)
    expect(await tmux.hasSession('ist--m1')).toBe(true)
    expect(sup.calls.filter((c) => c[0] === 'has').map((c) => c[1])).toEqual(['ist--m1', 'ist--m1'])
  })
  it('listSessions returns user names', async () => {
    expect(await tmux.listSessions()).toEqual(['m1'])
  })
  it('capturePane targets ist--m1', async () => {
    expect(await tmux.capturePane('m1')).toBe('screen of ist--m1')
  })
  it('missing session → TerminalSessionNotFoundError', async () => {
    await expect(tmux.capturePane('m2')).rejects.toBeInstanceOf(TerminalSessionNotFoundError)
  })
  it('getCurrentSession strips ist--', async () => {
    const prev = process.env.IST_SESSION_NAME
    process.env.IST_SESSION_NAME = 'ist--m1'
    try {
      expect(await tmux.getCurrentSession()).toBe('m1')
    } finally {
      if (prev === undefined) delete process.env.IST_SESSION_NAME
      else process.env.IST_SESSION_NAME = prev
    }
  })
  it('toUserSessionName: tmux names unchanged', () => {
    expect(tmux.toUserSessionName('ist--m1', 'tmux')).toBe('ist--m1')
    expect(tmux.toUserSessionName('ist--m1', 'conpty')).toBe('m1')
    expect(tmux.toUserSessionName('m1', 'conpty')).toBe('m1')
  })
})

describe('M9: multi-line is always bracketed on ConPTY', () => {
  beforeEach(() => {
    sup.up = true
    sup.sessions.add('ist--m1')
  })
  it('sendText / sendKeys: bracketed paste, then Enter as a key', async () => {
    await tmux.sendKeys('m1', 'a\nb\nc', { postPasteDelay: 0 })
    const io = sup.calls.filter((c) => c[0] === 'sendText' || c[0] === 'send')
    expect(io).toEqual([
      ['sendText', 'ist--m1', 'a\rb\rc', { bracketed: true }],
      ['send', 'ist--m1', 'Enter', { enter: undefined, asKeyName: true }],
    ])
  })
  it('sendLiteral with newlines → bracketed paste', async () => {
    await tmux.sendLiteral('m1', 'x\ny')
    expect(sup.calls.filter((c) => c[0] === 'sendText')).toEqual([['sendText', 'ist--m1', 'x\ry', { bracketed: true }]])
    expect(sup.calls.some((c) => c[0] === 'send')).toBe(false)
  })
  it('sendLiteral single line → raw literal write (unchanged)', async () => {
    await tmux.sendLiteral('m1', 'Enter')
    expect(sup.calls.filter((c) => c[0] === 'send')).toEqual([['send', 'ist--m1', 'Enter', { enter: undefined, asKeyName: false }]])
  })
})
