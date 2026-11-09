/**
 * isSessionWaiting (v0.4.0): server wait + screen guard
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockGetStatus = vi.fn()
const mockGetAllStatuses = vi.fn()
const mockConnect = vi.fn()
let mockIsConnected = false

vi.mock('@ist/detector-client', () => ({
  DetectionClient: vi.fn().mockImplementation(() => ({
    getStatus: mockGetStatus,
    getAllStatuses: mockGetAllStatuses,
    connect: mockConnect,
    disconnect: vi.fn(),
    get isConnected() {
      return mockIsConnected
    },
  })),
}))

import { readFileSync } from 'fs'
import { join } from 'path'
import { isSessionWaiting, SERVER_OVERRIDDEN, SESSION_ENDED, STARTUP_DIALOG_HINT } from './waiting'
import { clearDetectors } from './detector'

const RULE = '─'.repeat(40)
const IDLE = ['● Done.', RULE, '❯ ', RULE, '  ? for shortcuts'].join('\n')
/** Neither dialog nor input box: a server 'waiting' stands */
const NEUTRAL = 'full-screen output\nwithout a prompt'
const DIALOG = [' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel · Tab to amend'].join('\n')
const fixture = (n: string) => readFileSync(join(__dirname, '__fixtures__', '2026-10-30', n), 'utf-8')
const screen = (text: string) => vi.fn().mockResolvedValue(text)
/** Default: the tmux session exists (never touches a real tmux server) */
const alive = () => vi.fn().mockResolvedValue('exists')
const opts = (capture: ReturnType<typeof screen>, extra = {}) => ({
  capture,
  sessionCheck: alive(),
  serverWaitMs: 200,
  connectTimeoutMs: 200,
  ...extra,
})

describe('isSessionWaiting (server + screen)', () => {
  beforeEach(() => {
    clearDetectors()
    mockGetStatus.mockReset()
    mockGetAllStatuses.mockReset().mockReturnValue(new Map())
    mockConnect.mockReset().mockResolvedValue(undefined)
    mockIsConnected = true
  })

  it('server waiting + dialog on screen → blocks', async () => {
    mockGetStatus.mockReturnValue({ primary: 'waiting' })
    const r = await isSessionWaiting('ist--w', opts(screen(DIALOG)))
    expect(r).toMatchObject({ waiting: true, detail: 'permission', source: 'server', reason: 'esc-footer' })
  })

  it('server waiting + live input box (idle) → allowed, server overridden', async () => {
    mockGetStatus.mockReturnValue({ primary: 'waiting' })
    const r = await isSessionWaiting('ist--w', opts(screen(IDLE)))
    expect(r).toEqual({ waiting: false, source: 'screen', reason: SERVER_OVERRIDDEN })
  })

  it('server waiting + real working screens from 2026-10-30 → allowed', async () => {
    mockGetStatus.mockReturnValue({ primary: 'waiting' })
    for (const f of ['working-server-waiting-empty.txt', 'working-server-waiting-typed1.txt']) {
      const r = await isSessionWaiting('ist--w', opts(screen(fixture(f))))
      expect(r).toMatchObject({ waiting: false, reason: SERVER_OVERRIDDEN })
    }
  })

  it('server waiting + real dialog from 2026-10-30 → blocks', async () => {
    mockGetStatus.mockReturnValue({ primary: 'waiting' })
    const r = await isSessionWaiting('ist--w', opts(screen(fixture('dialog-foreman-1.txt'))))
    expect(r).toMatchObject({ waiting: true, source: 'server' })
  })

  it('server waiting + capture fails → blocks (fail closed)', async () => {
    mockGetStatus.mockReturnValue({ primary: 'waiting' })
    const cap = vi.fn().mockRejectedValue(new Error('tmux timeout'))
    const r = await isSessionWaiting('ist--w', opts(cap))
    expect(r).toMatchObject({ waiting: true, source: 'server' })
  })

  it('server waiting + unrecognised screen (no input box, no dialog) → blocks', async () => {
    mockGetStatus.mockReturnValue({ primary: 'waiting' })
    const r = await isSessionWaiting('ist--w', opts(screen('some full-screen UI\nwithout a prompt')))
    expect(r).toMatchObject({ waiting: true, source: 'server' })
  })

  it('waits for the first status report instead of reading an empty cache (race fix)', async () => {
    // Cache empty right after connect; status arrives ~60ms later
    let ready = false
    setTimeout(() => (ready = true), 60)
    mockGetStatus.mockImplementation(() => (ready ? { primary: 'waiting' } : undefined))
    const r = await isSessionWaiting('ist--w', opts(screen(NEUTRAL)))
    expect(r).toMatchObject({ waiting: true, source: 'server' })
  })

  it('looks the session up under aliases (server keys by IST name)', async () => {
    mockGetStatus.mockImplementation((n: string) => (n === 'w' ? { primary: 'waiting' } : undefined))
    const r = await isSessionWaiting('ist--w', opts(screen(NEUTRAL), { aliases: ['w'] }))
    expect(r).toMatchObject({ waiting: true, source: 'server' })
  })

  it('server idle but dialog on screen → blocks (double guard)', async () => {
    mockGetStatus.mockReturnValue({ primary: 'idle' })
    const r = await isSessionWaiting('ist--w', opts(screen(DIALOG)))
    expect(r).toMatchObject({ waiting: true, source: 'screen', reason: 'esc-footer' })
  })

  it('server active and no dialog → not waiting (active sessions still receive)', async () => {
    mockGetStatus.mockReturnValue({ primary: 'active' })
    const r = await isSessionWaiting('ist--w', opts(screen(IDLE)))
    expect(r).toEqual({ waiting: false, source: 'server' })
  })

  it('no status (init arrived without the session) → screen fallback blocks dialog', async () => {
    mockGetStatus.mockReturnValue(undefined)
    mockGetAllStatuses.mockReturnValue(new Map([['other', { primary: 'idle' }]]))
    const cap = screen(DIALOG)
    const r = await isSessionWaiting('ist--w', opts(cap))
    expect(r).toMatchObject({ waiting: true, source: 'screen' })
    expect(cap).toHaveBeenCalledWith('ist--w')
  })

  it('no status before timeout → screen fallback', async () => {
    mockGetStatus.mockReturnValue(undefined)
    const t0 = Date.now()
    const r = await isSessionWaiting('ist--w', opts(screen(DIALOG)))
    expect(r).toMatchObject({ waiting: true, source: 'screen' })
    expect(Date.now() - t0).toBeGreaterThanOrEqual(180)
  })

  it('unknown status → screen fallback', async () => {
    mockGetStatus.mockReturnValue({ primary: 'unknown' })
    const r = await isSessionWaiting('ist--w', opts(screen(DIALOG)))
    expect(r).toMatchObject({ waiting: true, source: 'screen' })
  })

  it('connection failure (catch) → screen fallback blocks dialog', async () => {
    mockIsConnected = false
    mockConnect.mockRejectedValue(new Error('ECONNREFUSED'))
    const r = await isSessionWaiting('ist--w', opts(screen(DIALOG)))
    expect(r).toMatchObject({ waiting: true, source: 'screen' })
  })

  it('connect hangs → times out, screen fallback', async () => {
    mockIsConnected = false
    mockConnect.mockReturnValue(new Promise(() => {}))
    const r = await isSessionWaiting('ist--w', opts(screen(DIALOG)))
    expect(r).toMatchObject({ waiting: true, source: 'screen' })
  })

  it('connection failure and idle screen → not waiting (send allowed)', async () => {
    mockIsConnected = false
    mockConnect.mockRejectedValue(new Error('ECONNREFUSED'))
    const r = await isSessionWaiting('ist--w', opts(screen(IDLE)))
    expect(r).toEqual({ waiting: false, source: 'screen' })
  })

  it('screen capture fails → not waiting (send will fail on tmux itself)', async () => {
    mockGetStatus.mockReturnValue({ primary: 'idle' })
    const cap = vi.fn().mockRejectedValue(new Error("can't find session"))
    const r = await isSessionWaiting('ist--w', opts(cap))
    expect(r.waiting).toBe(false)
  })

  it('skipServer → screen only', async () => {
    const r = await isSessionWaiting('ist--w', opts(screen(DIALOG), { skipServer: true }))
    expect(r).toMatchObject({ waiting: true, source: 'screen' })
    expect(mockConnect).not.toHaveBeenCalled()
  })

  // v0.4.1-beta.1: dead session with a stale server 'waiting'
  describe('session ended (tmux cross-check)', () => {
    const gone = () => vi.fn().mockRejectedValue(new Error("can't find session: ist--w"))
    const ENDED = { waiting: false, detail: 'ended', source: 'tmux', reason: SESSION_ENDED }

    it('server waiting + capture fails + session missing → ended, not waiting', async () => {
      mockGetStatus.mockReturnValue({ primary: 'waiting' })
      const check = vi.fn().mockResolvedValue('missing')
      const r = await isSessionWaiting('ist--w', opts(gone(), { sessionCheck: check }))
      expect(r).toMatchObject(ENDED)
      expect(r.hint).toMatch(/no longer exists/)
      expect(check).toHaveBeenCalledWith('ist--w')
    })

    it('server waiting + capture fails + check timed out (unknown) → still blocks', async () => {
      mockGetStatus.mockReturnValue({ primary: 'waiting' })
      const check = vi.fn().mockResolvedValue('unknown')
      const r = await isSessionWaiting('ist--w', opts(gone(), { sessionCheck: check }))
      expect(r).toMatchObject({ waiting: true, detail: 'permission', source: 'server' })
    })

    it('server waiting + capture fails + session exists → still blocks', async () => {
      mockGetStatus.mockReturnValue({ primary: 'waiting' })
      const r = await isSessionWaiting('ist--w', opts(gone()))
      expect(r).toMatchObject({ waiting: true, source: 'server' })
    })

    it('screen captured → no liveness call (a live pane is a live session)', async () => {
      mockGetStatus.mockReturnValue({ primary: 'waiting' })
      const check = vi.fn().mockResolvedValue('missing')
      const r = await isSessionWaiting('ist--w', opts(screen(DIALOG), { sessionCheck: check }))
      expect(r.waiting).toBe(true)
      expect(check).not.toHaveBeenCalled()
    })

    it('server idle/no answer + capture fails + session missing → ended', async () => {
      mockGetStatus.mockReturnValue({ primary: 'idle' })
      const r1 = await isSessionWaiting(
        'ist--w',
        opts(gone(), { sessionCheck: vi.fn().mockResolvedValue('missing') })
      )
      expect(r1).toMatchObject(ENDED)
      const r2 = await isSessionWaiting(
        'ist--w',
        opts(gone(), { skipServer: true, sessionCheck: vi.fn().mockResolvedValue('missing') })
      )
      expect(r2).toMatchObject(ENDED)
    })

    it('server idle + capture fails + unknown → not waiting, no ended detail', async () => {
      mockGetStatus.mockReturnValue({ primary: 'idle' })
      const r = await isSessionWaiting(
        'ist--w',
        opts(gone(), { sessionCheck: vi.fn().mockResolvedValue('unknown') })
      )
      expect(r.waiting).toBe(false)
      expect(r.detail).toBeUndefined()
    })
  })

  describe('folder-trust dialog (unnumbered, real capture)', () => {
    const trust = () => screen(fixture('dialog-folder-trust.txt'))
    it('server waiting → blocks', async () => {
      mockGetStatus.mockReturnValue({ primary: 'waiting' })
      const r = await isSessionWaiting('ist--w', opts(trust()))
      // same result as before (waiting/detail/source); reason + hint name the start-up dialog
      expect(r).toEqual({
        waiting: true,
        detail: 'permission',
        source: 'server',
        reason: 'startup-dialog',
        hint: STARTUP_DIALOG_HINT,
      })
    })
    it('server idle / no server → screen blocks', async () => {
      mockGetStatus.mockReturnValue({ primary: 'idle' })
      expect(await isSessionWaiting('ist--w', opts(trust()))).toEqual({
        waiting: true,
        detail: 'permission',
        source: 'screen',
        reason: 'startup-dialog',
        hint: STARTUP_DIALOG_HINT,
      })
      expect(
        await isSessionWaiting('ist--w', opts(trust(), { skipServer: true }))
      ).toMatchObject({ waiting: true, source: 'screen' })
    })
    it('an ordinary permission dialog gets the read / answer / report hint', async () => {
      mockGetStatus.mockReturnValue({ primary: 'waiting' })
      const r = await isSessionWaiting('ist--w', opts(screen(DIALOG)))
      expect(r.hint).toMatch(/Read the dialog \(imessenger pending ist--w --full\)\./)
      expect(r.hint).toMatch(/answer it \(key \/ send --no-enter\), then send again\./)
      expect(r.hint).toMatch(/report it to your manager\./)
      expect(r.hint).not.toMatch(/--expect/)
      expect(r.hint).not.toMatch(/approver/)
      expect(r.hint).not.toMatch(/imessenger approve/)
      expect(r.hint).not.toMatch(/press the option/i)
      expect(r.hint).not.toMatch(/foreman/)
    })
    it('the hint names the session by its IST name, on the server path and the screen path', async () => {
      const options = { ...opts(screen(DIALOG)), aliases: ['worker'] }
      mockGetStatus.mockReturnValue({ primary: 'waiting' })
      const server = await isSessionWaiting('ist--worker', options)
      expect(server.source).toBe('server')
      expect(server.hint).toMatch(/imessenger pending worker --full/)
      mockGetStatus.mockReturnValue({ primary: 'idle' })
      const onScreen = await isSessionWaiting('ist--worker', options)
      expect(onScreen.source).toBe('screen')
      expect(onScreen.hint).toMatch(/imessenger pending worker --full/)
    })
    it('a server waiting with an unreadable pane still names the session (fail closed)', async () => {
      mockGetStatus.mockReturnValue({ primary: 'waiting' })
      const r = await isSessionWaiting('ist--worker', {
        ...opts(vi.fn().mockRejectedValue(new Error('capture failed'))),
        aliases: ['worker'],
        sessionCheck: async () => 'exists',
      })
      expect(r).toMatchObject({ waiting: true, source: 'server' })
      expect(r.hint).toMatch(/imessenger pending worker --full/)
    })
  })
})
