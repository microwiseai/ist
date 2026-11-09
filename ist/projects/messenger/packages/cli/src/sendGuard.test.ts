import { describe, it, expect, vi } from 'vitest'
import { checkSendAllowed, EXIT_REJECTED_WAITING } from './sendGuard.js'

const session = { name: 'worker', tmuxSession: 'ist--worker' }

describe('checkSendAllowed', () => {
  it('rejects with exit 5 (REJECTED_WAITING) when the target is waiting', async () => {
    const check = vi.fn().mockResolvedValue({
      waiting: true,
      detail: 'permission',
      hint: "Use 'imessenger approve' to answer the pending prompt first",
      source: 'screen',
      reason: 'esc-footer',
    })
    const r = await checkSendAllowed('worker', session, check)
    expect(EXIT_REJECTED_WAITING).toBe(5)
    expect(r.allowed).toBe(false)
    expect(r.exitCode).toBe(5)
    expect(r.messages[0]).toContain("Cannot send: session 'worker' is waiting for permission (screen: esc-footer)")
    expect(r.messages[1]).toContain('imessenger approve')
  })

  it('allows sending when not waiting', async () => {
    const r = await checkSendAllowed('worker', session, vi.fn().mockResolvedValue({ waiting: false }))
    expect(r).toEqual({ allowed: true, messages: [], dialog: false })
  })

  it('checks the tmux session and passes the IST name as alias for the server', async () => {
    const check = vi.fn().mockResolvedValue({ waiting: false })
    await checkSendAllowed('worker', session, check)
    expect(check).toHaveBeenCalledWith('ist--worker', { aliases: ['worker'] })
  })
})
