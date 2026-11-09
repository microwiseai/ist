/**
 * SessionMonitor × SessionSource (passbook §3.2-1): sessions that appear after
 * start are added + subscribed; sessions gone from N consecutive listings are
 * removed + unsubscribed; pinned (constructor) names stay; a failed listing
 * changes nothing. Fake detection client, fake tmux, fake timers.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('child_process', () => ({ execSync: vi.fn(() => '') }))
vi.mock('@ist/messenger-inbox', () => ({ InboxProcessor: class { start() {} stop() {} } }))
vi.mock('@ist/connection-config', () => ({
  getDetectionServer: vi.fn(() => 'wss://example.test/ws'),
  getLoggedInUserId: vi.fn(() => 'test-user'),
  getToken: vi.fn(() => undefined),
}))

const clients: any[] = []
vi.mock('@ist/detector-client', () => ({
  DetectionClient: class {
    isConnected = true
    subscribed = new Map<string, number>()
    unsubscribed: string[] = []
    constructor() { clients.push(this) }
    onStatus(n: string) {
      this.subscribed.set(n, (this.subscribed.get(n) ?? 0) + 1)
      return () => { this.unsubscribed.push(n) }
    }
    onConnect(cb: () => void) { setTimeout(cb, 0) }
    onDisconnect() {}
    onError() {}
    getStatus() { return undefined }
    async connect() {}
    disconnect() {}
  },
}))

import { SessionMonitor } from '../monitor.js'
import type { SessionSource } from '../sessionSource.js'

describe('SessionMonitor session source', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    clients.length = 0
  })
  afterEach(() => vi.useRealTimers())

  function setup(pinned: string[] = []) {
    let live: string[] | null = ['a', 'b']
    let lists = 0
    const source: SessionSource = { list: async () => { lists++; return live === null ? null : [...live] } }
    const changes: Array<{ added: string[]; removed: string[] }> = []
    const resets: string[] = []
    const monitor = new SessionMonitor(pinned, {
      notifySession: 'm',
      interval: 1500,
      dryRun: true,
      sessionSource: source,
      sessionSourceIntervalMs: 3000,
      onSessionsChanged: (c) => changes.push(c),
      approvalHandler: {
        handlePermission: async () => ({ action: 'skipped', reason: 't', consecutiveApproves: 0 }),
        resetSession: (s) => resets.push(s),
      },
    })
    const notes: string[] = []
    const notifier = (monitor as any).notifier
    vi.spyOn(notifier, 'notify').mockImplementation((...a: any[]) => { notes.push(`${a[1]}:${a[0]}`) })
    vi.spyOn(notifier, 'log').mockImplementation(() => {})
    return {
      monitor, changes, resets, notes,
      setLive: (v: string[] | null) => { live = v },
      lists: () => lists,
    }
  }

  it('initial listing before the first poll; new sessions added + subscribed', async () => {
    const t = setup()
    await t.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    const client = clients[0]
    expect(t.monitor.watchedSessions.sort()).toEqual(['a', 'b'])
    expect(client.subscribed.get('a')).toBeGreaterThanOrEqual(1)

    t.setLive(['a', 'b', 'c'])
    await vi.advanceTimersByTimeAsync(3100)
    expect(t.monitor.watchedSessions.sort()).toEqual(['a', 'b', 'c'])
    expect(client.subscribed.get('c')).toBe(1)
    expect(t.changes.at(-1)).toEqual({ added: ['c'], removed: [] })
    t.monitor.stop()
  })

  it('removal only after 2 consecutive misses; unsubscribed + approver reset; no stopped notice', async () => {
    const t = setup()
    await t.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    const client = clients[0]
    t.setLive(['a'])
    await vi.advanceTimersByTimeAsync(3100) // miss 1
    expect(t.monitor.watchedSessions.sort()).toEqual(['a', 'b'])
    await vi.advanceTimersByTimeAsync(3100) // miss 2 → removed
    expect(t.monitor.watchedSessions).toEqual(['a'])
    expect(client.unsubscribed).toContain('b')
    expect(t.resets).toContain('b')
    expect(t.changes.at(-1)).toEqual({ added: [], removed: ['b'] })
    expect(t.notes.filter((n) => n.startsWith('stopped:'))).toEqual([])

    // A session that reappears between misses resets its miss count.
    t.setLive([])
    await vi.advanceTimersByTimeAsync(3100) // a: miss 1
    t.setLive(['a'])
    await vi.advanceTimersByTimeAsync(3100) // back
    t.setLive([])
    await vi.advanceTimersByTimeAsync(3100) // a: miss 1 again
    expect(t.monitor.watchedSessions).toEqual(['a'])
    t.monitor.stop()
  })

  it('failed listing (null) changes nothing; pinned names are never removed', async () => {
    const t = setup(['pinned'])
    await t.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    expect(t.monitor.watchedSessions.sort()).toEqual(['a', 'b', 'pinned'])
    t.setLive(null)
    await vi.advanceTimersByTimeAsync(3 * 3100)
    expect(t.monitor.watchedSessions.sort()).toEqual(['a', 'b', 'pinned'])
    t.setLive([])
    await vi.advanceTimersByTimeAsync(2 * 3100)
    expect(t.monitor.watchedSessions).toEqual(['pinned'])
    t.monitor.stop()
  })

  it('re-lists on the source interval, not on every poll', async () => {
    const t = setup()
    await t.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    const before = t.lists()
    await vi.advanceTimersByTimeAsync(9000) // 6 polls of 1500 ms
    expect(t.lists() - before).toBe(3)
    t.monitor.stop()
  })
})
