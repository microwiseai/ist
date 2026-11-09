// 0.5.1: opts.cli — a caller-given CLI kind (session metadata) skips detectCli; absent → detected
// exactly as before.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import * as tmux from '../src/tmux.js'
import * as observer from '../src/observer.js'
import { sendWithRetry, sendEnterWithVerify } from '../src/send-retry.js'
import { submitIfBox } from '../src/submit.js'
import { resolveCli } from '../src/cli.js'

vi.mock('../src/tmux.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/tmux.js')>()
  const hasSession = vi.fn().mockResolvedValue(true)
  return {
    hasSession,
    checkSession: async (s: string) => (await hasSession(s)) ? 'exists' : 'missing',
    sessionCheckError: real.sessionCheckError,
    capturePane: vi.fn(),
    pasteText: vi.fn().mockResolvedValue(undefined),
    pasteTextBracketed: vi.fn().mockResolvedValue(undefined),
    paneInfo: vi.fn().mockResolvedValue({ sessionCreatedMs: null, paneCommand: null }),
    sendEnter: vi.fn().mockResolvedValue(undefined),
    sendEscape: vi.fn(),
    sleep: vi.fn().mockResolvedValue(undefined),
  }
})

vi.mock('../src/observer.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/observer.js')>()
  return { ...real, detectCli: vi.fn(real.detectCli) }
})

const RULE = '─'.repeat(40)
const claudePane = (box: string) => `Claude Code v2.1.0\n${RULE}\n❯ ${box}\n${RULE}\n  ? for shortcuts\n`
const shellPane = '$ ls\nfoo bar\n$ '

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(tmux.hasSession).mockResolvedValue(true)
  vi.mocked(tmux.paneInfo).mockResolvedValue({ sessionCreatedMs: null, paneCommand: null } as any)
})

describe('resolveCli', () => {
  it('returns a valid given kind without detecting', () => {
    for (const k of ['claude', 'codex', 'other'] as const) {
      expect(resolveCli(k, claudePane(''), 'bash')).toBe(k)
    }
    expect(observer.detectCli).not.toHaveBeenCalled()
  })
  it('absent or unknown value → detectCli (unchanged)', () => {
    expect(resolveCli(undefined, claudePane(''), null)).toBe('claude')
    expect(resolveCli('gemini', shellPane, 'bash')).toBe('other')
    expect(observer.detectCli).toHaveBeenCalledTimes(2)
  })
})

describe('sendWithRetry opts.cli', () => {
  it('given → detectCli not called, the given kind is used', async () => {
    vi.mocked(tmux.capturePane).mockResolvedValue(claudePane(''))
    const r = await sendWithRetry('s', 'hello there', { cli: 'other', skipVerify: true })
    expect(observer.detectCli).not.toHaveBeenCalled()
    expect(r.cli).toBe('other')
    expect(r.method).toBe('none') // 'other' → no box → legacy path (skipVerify)
  })
  it('absent → detected as before', async () => {
    vi.mocked(tmux.capturePane).mockResolvedValue(claudePane(''))
    const r = await sendWithRetry('s', 'hello there', { skipVerify: true })
    expect(observer.detectCli).toHaveBeenCalled()
    expect(r.cli).toBe('claude')
  })
  it('given claude on a screen detection calls other → treated as claude (no box → not-ready)', async () => {
    vi.mocked(tmux.capturePane).mockResolvedValue(shellPane)
    const r = await sendWithRetry('s', 'hello there', { cli: 'claude' })
    expect(observer.detectCli).not.toHaveBeenCalled()
    expect(r.cli).toBe('claude')
    expect(r.outcome).toBe('not-ready')
    expect(tmux.pasteTextBracketed).not.toHaveBeenCalled()
  })
  it('young-session wait with cli given → detectCli not called', async () => {
    vi.mocked(tmux.paneInfo).mockResolvedValue({ sessionCreatedMs: Date.now(), paneCommand: 'node' } as any)
    vi.mocked(tmux.capturePane).mockResolvedValue(shellPane)
    const r = await sendWithRetry('s', 'hi', { cli: 'codex', youngReadyWaitMs: 1, pollInterval: 1 })
    expect(observer.detectCli).not.toHaveBeenCalled()
    expect(r.cli).toBe('codex')
    expect(r.outcome).toBe('not-ready')
  })
})

describe('sendEnterWithVerify opts.cli', () => {
  it('given → detectCli not called', async () => {
    vi.mocked(tmux.capturePane).mockResolvedValue(claudePane(''))
    const r = await sendEnterWithVerify('s', 'hello', { cli: 'other', skipVerify: true })
    expect(observer.detectCli).not.toHaveBeenCalled()
    expect(r.cli).toBe('other')
  })
  it('absent → detected as before', async () => {
    vi.mocked(tmux.capturePane).mockResolvedValue(claudePane(''))
    const r = await sendEnterWithVerify('s', 'hello', { skipVerify: true })
    expect(observer.detectCli).toHaveBeenCalled()
    expect(r.cli).toBe('claude')
  })
})

describe('submitIfBox opts.cli', () => {
  it('given → detectCli not called, the given kind decides', async () => {
    vi.mocked(tmux.capturePane).mockResolvedValue(claudePane('hello there'))
    const r = await submitIfBox('s', 'hello there', { cli: 'other' })
    expect(observer.detectCli).not.toHaveBeenCalled()
    expect(r.cli).toBe('other')
    expect(r.outcome).toBe('unobservable')
    expect(tmux.sendEnter).not.toHaveBeenCalled()
  })
  it('absent → detected as before', async () => {
    vi.mocked(tmux.capturePane).mockResolvedValue(claudePane('something else'))
    const r = await submitIfBox('s', 'hello there')
    expect(observer.detectCli).toHaveBeenCalled()
    expect(r.cli).toBe('claude')
    expect(r.outcome).toBe('mismatch')
  })
})
