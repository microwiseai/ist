import { describe, it, expect } from 'vitest'
import {
  createIstSessionSource,
  liveIstSessions,
  isApproverSession,
  isGatekeeperOff,
} from '../sessionSource.js'
import { resolveEscalationRecipient, createRecipientResolver, recipientLabel } from '../recipient.js'

describe('liveIstSessions (pure)', () => {
  it('tmux ist--* + registry entries whose tmux is running; approver sessions excluded', () => {
    const tmux = ['ist--mgr', 'ist--w1', 'ist--sbot-w1-approver', 'other', 'custom-tmux']
    const reg = [
      { name: 'w1' },                                   // duplicate of tmux → once
      { name: 'reg-only', tmuxSession: 'custom-tmux' }, // registry with a live non-ist-- tmux
      { name: 'dead', tmuxSession: 'ist--dead' },       // registry with dead tmux → not live
    ]
    expect(liveIstSessions(tmux, reg)).toEqual(['mgr', 'reg-only', 'w1'])
  })

  it('exclusion predicate; a throwing predicate keeps the session (coverage over opt-out)', () => {
    expect(liveIstSessions(['ist--a', 'ist--b'], [], (n) => n === 'a')).toEqual(['b'])
    expect(liveIstSessions(['ist--a'], [], () => { throw new Error('x') })).toEqual(['a'])
  })

  it('approver / marker helpers', () => {
    expect(isApproverSession('sbot-smon-mgr-a-core-approver')).toBe(true)
    expect(isApproverSession('ist--sbot-x-approver')).toBe(true)
    expect(isApproverSession('sbot-mgr')).toBe(false)
    for (const v of ['off', 'OFF', 'false', '0', 'no', false, 0]) expect(isGatekeeperOff(v)).toBe(true)
    for (const v of [undefined, null, 'on', true, 1, '']) expect(isGatekeeperOff(v)).toBe(false)
  })
})

describe('createIstSessionSource (fake tmux / fs)', () => {
  it('lists live sessions, honours smon.gatekeeper=off and exclude', async () => {
    const src = createIstSessionSource({
      listTmux: async () => ['ist--mgr', 'ist--w1', 'ist--w2', 'ist--sbot-w1-approver'],
      readRegistry: () => [],
      readGatekeeperMarker: (s) => (s === 'w2' ? 'off' : undefined),
      exclude: (s) => s === 'mgr',
    })
    expect(await src.list()).toEqual(['w1'])
  })

  it('tmux failure → null (unknown), not an empty list', async () => {
    const src = createIstSessionSource({ listTmux: async () => null, readRegistry: () => [] })
    expect(await src.list()).toBeNull()
    const throwing = createIstSessionSource({ listTmux: async () => { throw new Error('boom') }, readRegistry: () => [] })
    expect(await throwing.list()).toBeNull()
  })

  it('broken registry / marker readers do not break the listing', async () => {
    const src = createIstSessionSource({
      listTmux: async () => ['ist--a'],
      readRegistry: () => { throw new Error('eacces') },
      readGatekeeperMarker: () => { throw new Error('corrupt') },
    })
    expect(await src.list()).toEqual(['a'])
  })
})

describe('escalation recipient (manager ?? owner)', () => {
  const managers: Record<string, string> = { w1: 'mgr', loop: 'loop', w2: 'ist--mgr2', bad: 'a b' }

  it('manager when set', () => {
    expect(resolveEscalationRecipient('w1', { managerOf: (s) => managers[s], owner: 'owner-term' })).toEqual({ kind: 'manager', target: 'mgr' })
    expect(resolveEscalationRecipient('ist--w2', { managerOf: (s) => managers[s] })).toEqual({ kind: 'manager', target: 'mgr2' })
  })

  it('owner when no manager / self-loop / invalid / manager down; null owner allowed', () => {
    const deps = { managerOf: (s: string) => managers[s], owner: 'owner-term' }
    expect(resolveEscalationRecipient('mgr', deps)).toEqual({ kind: 'owner', target: 'owner-term', why: 'no-manager' })
    expect(resolveEscalationRecipient('loop', deps)).toEqual({ kind: 'owner', target: 'owner-term', why: 'self' })
    expect(resolveEscalationRecipient('bad', deps)).toEqual({ kind: 'owner', target: 'owner-term', why: 'no-manager' })
    expect(resolveEscalationRecipient('w1', { ...deps, isAlive: () => false })).toEqual({ kind: 'owner', target: 'owner-term', why: 'manager-down' })
    expect(resolveEscalationRecipient('mgr', { managerOf: () => undefined })).toEqual({ kind: 'owner', target: null, why: 'no-manager' })
    expect(resolveEscalationRecipient('w1', { managerOf: () => { throw new Error('x') } }).kind).toBe('owner')
    expect(recipientLabel({ kind: 'owner', target: null, why: 'self' })).toBe('owner')
    expect(recipientLabel({ kind: 'manager', target: 'm' })).toBe('m')
  })

  it('cached resolver re-reads manager(S) after the TTL (reassignment picked up)', () => {
    let t = 0
    let mgr = 'm1'
    let reads = 0
    const resolve = createRecipientResolver({ managerOf: () => { reads++; return mgr }, ttlMs: 30_000, now: () => t })
    expect(resolve('w')).toEqual({ kind: 'manager', target: 'm1' })
    mgr = 'm2'
    t = 29_999
    expect(resolve('w')).toEqual({ kind: 'manager', target: 'm1' })
    t = 30_000
    expect(resolve('w')).toEqual({ kind: 'manager', target: 'm2' })
    expect(reads).toBe(2)
  })
})
