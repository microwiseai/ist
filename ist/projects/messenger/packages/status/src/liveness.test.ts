import { describe, it, expect, vi } from 'vitest'
import type { ITerminalBackend } from '@ist/terminal-backend'
import { checkSessionLiveness } from './liveness'

const fake = (has: boolean | Error, list: string[] | Error) =>
  async () =>
    ({
      hasSession: vi.fn(async () => {
        if (has instanceof Error) throw has
        return has
      }),
      listSessions: vi.fn(async (o?: { throwOnError?: boolean }) => {
        expect(o?.throwOnError).toBe(true)
        if (list instanceof Error) throw list
        return list.map((name) => ({ id: name, name, isActive: true }))
      }),
    }) as unknown as ITerminalBackend

describe('checkSessionLiveness', () => {
  it('has-session true → exists', async () => {
    expect(await checkSessionLiveness('ist--w', fake(true, new Error('unused')))).toBe('exists')
  })
  it('has-session false + list without it → missing', async () => {
    expect(await checkSessionLiveness('ist--w', fake(false, ['ist--w-1', 'other']))).toBe('missing')
  })
  it('has-session false + no server (list []) → missing', async () => {
    expect(await checkSessionLiveness('ist--w', fake(false, []))).toBe('missing')
  })
  it('has-session false (e.g. timed out) + list shows it → exists', async () => {
    expect(await checkSessionLiveness('ist--w', fake(false, ['ist--w']))).toBe('exists')
  })
  it('list-sessions timeout / tmux error → unknown, never missing', async () => {
    expect(await checkSessionLiveness('ist--w', fake(false, new Error('timed out')))).toBe('unknown')
  })
  it('backend load failure → unknown', async () => {
    expect(await checkSessionLiveness('ist--w', () => Promise.reject(new Error('no module')))).toBe(
      'unknown'
    )
  })
  // M10: read calls never boot a ConPTY supervisor; unreachable = no sessions
  it('ConPTY supervisor not reachable (autoStartDaemon=false) → missing', async () => {
    const e = new Error('ConPTY daemon not reachable and autoStartDaemon=false')
    expect(await checkSessionLiveness('ist--w', fake(e, new Error('unused')))).toBe('missing')
  })
})

describe('readBackend (M10)', () => {
  it('ConPTY read backend is built with autoStartDaemon=false, prefix ""', async () => {
    const tb = await import('@ist/terminal-backend')
    const { ConPtyBackend } = await import('@ist/terminal-backend/conpty')
    // option bag must be accepted by backend 0.5.1 (unknown keys throw)
    const b = new ConPtyBackend({ prefix: '', autoStartDaemon: false })
    expect(b.type).toBe('conpty')
    expect(tb.pickBackend({ platform: 'linux', conpty: { prefix: '', autoStartDaemon: false } }).type).toBe('tmux')
  })
})
