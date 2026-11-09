import { describe, it, expect, vi } from 'vitest'
import { approveGuarded, checkApproveAllowed, EXIT_NO_DIALOG, EXIT_REJECTED_WAITING } from './sendGuard.js'
import { parseApproveKeyArgs } from './approveKey.js'

const session = { name: 'worker', tmuxSession: 'ist--worker' }
const open = () => vi.fn().mockResolvedValue({ waiting: true, detail: 'permission', source: 'screen', reason: 'option-list' })
const closed = () => vi.fn().mockResolvedValue({ waiting: false, source: 'screen' })
const broken = () => vi.fn().mockRejectedValue(new Error('capture failed'))

describe('EXIT_NO_DIALOG', () => {
  it('is 7 and distinct from REJECTED_WAITING (5) and BUSY (6)', () => {
    expect(EXIT_NO_DIALOG).toBe(7)
    expect(EXIT_NO_DIALOG).not.toBe(EXIT_REJECTED_WAITING)
    expect(EXIT_NO_DIALOG).not.toBe(6)
  })
})

describe('checkApproveAllowed', () => {
  it('allows when a dialog is open', async () => {
    expect(await checkApproveAllowed('worker', session, open())).toEqual({ allowed: true, messages: [], dialog: true })
  })

  it('rejects with exit 7 when no dialog is open', async () => {
    const r = await checkApproveAllowed('worker', session, closed())
    expect(r.allowed).toBe(false)
    expect(r.exitCode).toBe(EXIT_NO_DIALOG)
    expect(r.messages[0]).toContain("no open permission/selection dialog detected in session 'worker' (screen); no keys sent")
    expect(r.messages[1]).toContain('--force')
  })

  it('fails closed (exit 7) when the detector throws', async () => {
    const r = await checkApproveAllowed('worker', session, broken())
    expect(r.allowed).toBe(false)
    expect(r.exitCode).toBe(EXIT_NO_DIALOG)
    expect(r.messages[0]).toContain('could not be determined (capture failed)')
  })

  it('uses the same detector call shape as send (tmux name + IST alias)', async () => {
    const check = open()
    await checkApproveAllowed('worker', session, check)
    expect(check).toHaveBeenCalledWith('ist--worker', { aliases: ['worker'] })
  })
})

describe('approveGuarded', () => {
  it('dialog open → keys sent', async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const r = await approveGuarded('worker', session, open(), send)
    expect(r.allowed).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('no dialog → nothing sent + exit 7', async () => {
    const send = vi.fn()
    const r = await approveGuarded('worker', session, closed(), send)
    expect(send).not.toHaveBeenCalled()
    expect(r.exitCode).toBe(EXIT_NO_DIALOG)
  })

  it('detector error → nothing sent + exit 7', async () => {
    const send = vi.fn()
    const r = await approveGuarded('worker', session, broken(), send)
    expect(send).not.toHaveBeenCalled()
    expect(r.exitCode).toBe(EXIT_NO_DIALOG)
  })

  it('--force → keys sent without consulting the detector', async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const check = closed()
    const r = await approveGuarded('worker', session, check, send, { force: true })
    expect(r.allowed).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    expect(check).not.toHaveBeenCalled()
  })
})

describe('parseApproveKeyArgs --force', () => {
  it('leaves force unset without the flag', () => {
    expect(parseApproveKeyArgs(['w', 'y'])).not.toHaveProperty('force')
  })
  it('parses --force in any position without consuming positionals', () => {
    expect(parseApproveKeyArgs(['--force', 'w', 'y'])).toEqual({ session: 'w', keys: 'y', named: false, withEnter: false, force: true })
  })
})
