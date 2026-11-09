import { describe, it, expect } from 'vitest'
import { cancelOnly, linuxCancelIo, type CancelIo } from './cancel.js'

function io(over: Partial<CancelIo> = {}) {
  const calls: string[] = []
  const base: CancelIo = {
    hasSession: async () => true,
    sendEscape: async (s) => { calls.push(`esc:${s}`) },
    sleep: async (ms) => { calls.push(`sleep:${ms}`) },
    capture: async (s) => { calls.push(`cap:${s}`); return '' },
  }
  return { io: { ...base, ...over }, calls }
}

describe('cancelOnly (basic primitives)', () => {
  it('Escape × N with 100ms between, then 500ms and one capture (messenger-cancel 0.2.0 sequence)', async () => {
    const { io: i, calls } = io()
    expect(await cancelOnly(i, 'ist--w', { escapeCount: 2 })).toEqual({ success: true })
    expect(calls).toEqual(['esc:ist--w', 'sleep:100', 'esc:ist--w', 'sleep:500', 'cap:ist--w'])
  })

  it('Linux argv is byte-identical to v0.7.3 (messenger-cancel 0.2.0 → send-retry 0.3.3, exact match; tmux-dip gate); Escapes accounted', async () => {
    const argv: string[][] = []
    const keys: string[] = []
    const lio = { ...linuxCancelIo((k) => keys.push(k), async (a) => { argv.push(a); return '' }), sleep: async () => {} }
    expect(await cancelOnly(lio, 'ist--w', { escapeCount: 2 })).toEqual({ success: true })
    expect(argv).toEqual([
      ['has-session', '-t', '=ist--w'],
      ['send-keys', '-t', '=ist--w:', 'Escape'],
      ['send-keys', '-t', '=ist--w:', 'Escape'],
      ['capture-pane', '-t', '=ist--w:', '-p'],
    ])
    expect(keys).toEqual(['Escape', 'Escape'])
  })

  it('Linux: has-session fails → false (no session), nothing sent', async () => {
    const argv: string[][] = []
    const lio = linuxCancelIo(() => {}, async (a) => { argv.push(a); throw new Error("can't find session") })
    expect((await cancelOnly(lio, 'w', { escapeCount: 2 })).success).toBe(false)
    expect(argv).toEqual([['has-session', '-t', '=w']])
  })

  it('missing session → "does not exist" (→ no-session), nothing sent', async () => {
    const { io: i, calls } = io({ hasSession: async () => false })
    const r = await cancelOnly(i, 'ist--w', { escapeCount: 2 })
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/does not exist/)
    expect(calls).toEqual([])
  })

  it('a failing Escape → success false with the error', async () => {
    const { io: i } = io({ sendEscape: async () => { throw new Error('boom') } })
    expect(await cancelOnly(i, 'w', { escapeCount: 2 })).toEqual({ success: false, error: 'boom' })
  })
})
