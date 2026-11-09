/**
 * ConPTY path (win32) without Windows: the real ConPtyBackend, chosen by pickBackend with
 * platform 'win32', driven on Linux against a pipe nobody listens on (M10), plus a fake backend for
 * the call shapes (name mapping, bracketed multi-line).
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as tmux from '../src/tmux.js'

afterEach(() => {
  tmux.__setBackendLoaderForTests(undefined)
  tmux.__setTmuxExecutorForTests(undefined)
})

/** loader whose pickBackend picks the win32 backend with send-retry's options */
async function win32Loader(pipe: string) {
  const real = await import('@ist/terminal-backend')
  const pick = vi.fn((o: Parameters<typeof real.pickBackend>[0]) =>
    real.pickBackend({ ...o, conpty: { ...o?.conpty, pipePath: pipe }, platform: 'win32' }))
  tmux.__setBackendLoaderForTests(async () => ({ ...real, pickBackend: pick }))
  return { real, pick }
}

describe('ConPTY: name mapping and no auto-start (M1, M10)', () => {
  it('backend options: prefix ist-- (m1 → ist--m1, ist--m1 kept), autoStartDaemon false', async () => {
    const real = await import('@ist/terminal-backend')
    const b = new real.ConPtyBackend({ ...tmux._CONPTY_OPTIONS }) as unknown as { resolveName(n: string): string }
    expect(b.resolveName('m1')).toBe('ist--m1')
    expect(b.resolveName('ist--m1')).toBe('ist--m1')
    expect(tmux._CONPTY_OPTIONS).toEqual({ prefix: 'ist--', autoStartDaemon: false })
  })

  it('no daemon on the pipe: hasSession → false (no supervisor started), capture → session not found, paneInfo → nulls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sr-conpty-'))
    try {
      const { real, pick } = await win32Loader(join(dir, 'no-daemon.sock'))
      const b = await tmux.__backendForTests()
      expect(b.type).toBe('conpty')
      expect(await tmux.hasSession('m1')).toBe(false)
      expect(await tmux.checkSession('m1')).toBe('missing')
      const err = await tmux.capturePane('m1', undefined, true).catch(e => e)
      expect(err).toBeInstanceOf(real.TerminalSessionNotFoundError)
      expect(String(err.message)).toMatch(/session not found: m1$/)
      expect(String(err.stderr)).toMatch(/daemon not reachable/)
      await expect(tmux.sendEnter('m1')).rejects.toBeInstanceOf(real.TerminalSessionNotFoundError)
      expect(await tmux.paneInfo('m1')).toEqual({ sessionCreatedMs: null, paneCommand: null })
      // the failed connection is not cached: every call builds a fresh backend (a daemon started
      // later is seen)
      expect(pick.mock.calls.length).toBeGreaterThan(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('ConPTY: multi-line text is always bracketed (M9)', () => {
  function fakeConpty() {
    const sendText = vi.fn(async () => {})
    const b = { type: 'conpty', displayName: 'fake', sendText }
    tmux.__setBackendLoaderForTests(async () => ({ pickBackend: () => b }) as never)
    return sendText
  }

  it('pasteText: multi-line → bracketed; single line → plain (unchanged)', async () => {
    const sendText = fakeConpty()
    await tmux.pasteText('m1', 'a\nb')
    await tmux.pasteText('m1', 'one line')
    expect(sendText.mock.calls).toEqual([
      [{ session: 'm1' }, 'a\nb', { bracketed: true }],
      [{ session: 'm1' }, 'one line'],
    ])
  })

  it('pasteTextBracketed stays bracketed', async () => {
    const sendText = fakeConpty()
    await tmux.pasteTextBracketed('m1', 'x\ny')
    expect(sendText.mock.calls).toEqual([[{ session: 'm1' }, 'x\ny', { bracketed: true }]])
  })
})
