import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../messenger.js', () => ({
  sendMessage: vi.fn(() => true),
  defaultDeliverer: { setLogger: vi.fn(), isQueued: vi.fn(() => false), queuedOutcome: vi.fn(() => undefined) },
}))

import { Notifier } from '../notifier.js'
import { sendMessage, defaultDeliverer } from '../messenger.js'
import { createRecipientResolver } from '../recipient.js'

describe('Notifier × recipient resolver (manager ?? owner)', () => {
  beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}) })
  afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks() })

  const managers: Record<string, string> = { w1: 'mgr-a', w2: 'mgr-b' }
  const resolver = createRecipientResolver({ managerOf: (s) => managers[s], owner: 'owner-term' })
  const toTarget = (s: string) => resolver(s).target

  it('each session’s notice goes to its own manager; manager-less → owner', () => {
    const n = new Notifier({ notifySession: 'watch-n', resolveRecipient: toTarget })
    n.notify('w1', 'escalation', 'bash:execute — x')
    n.notify('w2', 'escalation', 'bash:execute — y')
    n.notify('mgr-a', 'escalation', 'bash:execute — z')
    expect(vi.mocked(sendMessage).mock.calls.map((c) => c[0])).toEqual(['mgr-a', 'mgr-b', 'owner-term'])
    expect(vi.mocked(defaultDeliverer.queuedOutcome).mock.calls.map((c) => c[0])).toEqual(['mgr-a', 'mgr-b', 'owner-term'])
  })

  it('null owner / throwing resolver / no resolver → notifySession', () => {
    const noOwner = createRecipientResolver({ managerOf: () => undefined, owner: null })
    const n1 = new Notifier({ notifySession: 'watch-n', resolveRecipient: (s) => noOwner(s).target })
    n1.notify('x', 'escalation', 'a')
    const n2 = new Notifier({ notifySession: 'watch-n', resolveRecipient: () => { throw new Error('boom') } })
    n2.notify('x', 'escalation', 'b')
    const n3 = new Notifier({ notifySession: 'watch-n' })
    n3.notify('w1', 'escalation', 'c')
    expect(vi.mocked(sendMessage).mock.calls.map((c) => c[0])).toEqual(['watch-n', 'watch-n', 'watch-n'])
    expect(n3.recipientFor('w1')).toBe('watch-n')
  })
})
