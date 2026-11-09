/**
 * v0.5.0 read backend: options (tmux prefix '' unchanged, ConPTY prefix 'ist--',
 * autoStartDaemon false) and dropping a backend whose daemon connection failed
 * (ConPtyBackend caches the failed connection), so a supervisor started later
 * is seen.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const UNREACHABLE = 'ConPTY daemon not reachable and autoStartDaemon=false'

const state = vi.hoisted(() => ({
  made: [] as Array<{ opts: any; b: any }>,
  next: [] as Array<() => any>,
}))

vi.mock('@ist/terminal-backend', () => ({
  pickBackend: (opts: any) => {
    const b = state.next.shift()!()
    state.made.push({ opts, b })
    return b
  },
}))

const deadDaemon = () => ({
  displayName: 'ConPTY supervisor',
  hasSession: vi.fn(async () => {
    throw new Error(UNREACHABLE)
  }),
  listSessions: vi.fn(async () => {
    throw new Error(UNREACHABLE)
  }),
  capture: vi.fn(async () => {
    throw new Error(UNREACHABLE)
  }),
})
const liveDaemon = () => ({
  displayName: 'ConPTY supervisor',
  hasSession: vi.fn(async () => true),
  listSessions: vi.fn(async () => []),
  capture: vi.fn(async () => ({ content: 'plain', ansi: '\x1b[0;2mghost\x1b[0m', lineCount: 1, capturedAt: '' })),
})
const otherError = () => ({
  ...deadDaemon(),
  hasSession: vi.fn(async () => {
    throw new Error('timed out')
  }),
  listSessions: vi.fn(async () => {
    throw new Error('timed out')
  }),
})

beforeEach(() => {
  vi.resetModules()
  state.made.length = 0
  state.next.length = 0
})
afterEach(() => vi.unstubAllGlobals())

describe('readBackend', () => {
  it('pickBackend options: tmux prefix "" (Linux argv unchanged), ConPTY prefix "ist--", no autostart', async () => {
    state.next.push(liveDaemon)
    const { readBackend } = await import('./backend.js')
    await readBackend()
    expect(state.made[0].opts.tmux).toMatchObject({ prefix: '', exactMatch: true })
    expect(state.made[0].opts.conpty).toEqual({ prefix: 'ist--', autoStartDaemon: false })
  })

  it('ConPTY options are accepted by backend 0.5.1 and map m1 / ist--m1 to one name', async () => {
    const { ConPtyBackend } = await vi.importActual<typeof import('@ist/terminal-backend/conpty')>(
      '@ist/terminal-backend/conpty'
    )
    const b = new ConPtyBackend({ prefix: 'ist--', autoStartDaemon: false }) as any
    expect(b.resolveName('m1')).toBe('ist--m1')
    expect(b.resolveName('ist--m1')).toBe('ist--m1')
  })

  it('liveness: daemon unreachable → missing, backend dropped; a later supervisor is seen', async () => {
    state.next.push(deadDaemon, liveDaemon)
    const { checkSessionLiveness } = await import('./liveness.js')
    expect(await checkSessionLiveness('ist--m1')).toBe('missing')
    await Promise.resolve()
    expect(await checkSessionLiveness('ist--m1')).toBe('exists')
    expect(state.made).toHaveLength(2)
  })

  it('liveness: other errors keep the backend (unknown, no rebuild)', async () => {
    state.next.push(otherError)
    const { checkSessionLiveness } = await import('./liveness.js')
    expect(await checkSessionLiveness('ist--m1')).toBe('unknown')
    expect(await checkSessionLiveness('ist--m1')).toBe('unknown')
    expect(state.made).toHaveLength(1)
  })

  it('win32 capture: ANSI capture via the backend; unreachable rejects and drops the backend', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      state.next.push(deadDaemon, liveDaemon)
      const { capturePaneRaw } = await import('./screen.js')
      await expect(capturePaneRaw('m1')).rejects.toThrow(UNREACHABLE)
      await Promise.resolve()
      expect(await capturePaneRaw('m1')).toBe('\x1b[0;2mghost\x1b[0m')
      expect(state.made).toHaveLength(2)
      expect(state.made[1].b.capture).toHaveBeenCalledWith(
        { session: 'm1' },
        { ansi: true, throwOnError: true, timeoutMs: 2000 }
      )
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
  })
})
