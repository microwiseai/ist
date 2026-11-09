import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createEventWriter, readEvents, KNOWN_EVENT_TYPES } from '@ist/smon-events'
import {
  createDeliveryTracker,
  createWaitingTracker,
  readLiveSessions,
  startEventLog,
  startLiveEvents,
  type LiveSessionLike,
} from '../cli/eventWiring.js'

const esc = (at: number, delivery: string) => ({ at, reason: 'r', file: null, delivery })

function fakeWriter() {
  const emitted: any[] = []
  let closedSync = 0
  return {
    emitted,
    get closedSync() { return closedSync },
    writer: {
      emit: (e: any) => { emitted.push(e) },
      closeSync: () => { closedSync++ },
      close: async () => {},
      flush: async () => {},
      stats: () => ({}) as any,
    } as any,
  }
}

describe('createWaitingTracker', () => {
  it('first snapshot reports only waiting sessions; then each change; leaving while waiting → null', () => {
    const t = createWaitingTracker()
    expect(t.update([{ session: 'a', role: 'primary', waitingStatus: null }, { session: 'b', waitingStatus: 'pending' }]))
      .toEqual([{ session: 'b', role: 'primary', from: null, to: 'pending' }])
    expect(t.update([{ session: 'a', role: 'primary', waitingStatus: 'judging' }, { session: 'b', waitingStatus: 'pending' }]))
      .toEqual([{ session: 'a', role: 'primary', from: null, to: 'judging' }])
    expect(t.update([{ session: 'a', role: 'primary', waitingStatus: 'escalated' }]))
      .toEqual([
        { session: 'a', role: 'primary', from: 'judging', to: 'escalated' },
        { session: 'b', role: 'primary', from: 'pending', to: null },
      ])
    expect(t.update([{ session: 'a', role: 'primary', waitingStatus: 'escalated' }])).toEqual([])
  })

  it('same session in two roles is tracked separately; invalid entries ignored', () => {
    const t = createWaitingTracker()
    expect(t.update([
      { session: 'm', role: 'primary', waitingStatus: 'pending' },
      { session: 'm', role: 'self-watch', waitingStatus: null },
      null as any,
      { role: 'primary' } as any,
    ])).toEqual([{ session: 'm', role: 'primary', from: null, to: 'pending' }])
  })
})

describe('createDeliveryTracker', () => {
  it('one escalation: appears (from null), delivery changes, ends (to null) when it leaves', () => {
    const t = createDeliveryTracker()
    const s = (e: any): LiveSessionLike[] => [{ session: 'w', role: 'primary', escalation: e }]
    expect(t.update(s(null))).toEqual([])
    expect(t.update(s(esc(100, 'queued')))).toEqual([{ session: 'w', role: 'primary', at: 100, from: null, to: 'queued' }])
    expect(t.update(s(esc(100, 'queued')))).toEqual([])
    expect(t.update(s(esc(100, 'failed')))).toEqual([{ session: 'w', role: 'primary', at: 100, from: 'queued', to: 'failed' }])
    expect(t.update(s(esc(100, 'queued')))).toEqual([{ session: 'w', role: 'primary', at: 100, from: 'failed', to: 'queued' }])
    expect(t.update(s(esc(100, 'delivered')))).toEqual([{ session: 'w', role: 'primary', at: 100, from: 'queued', to: 'delivered' }])
    expect(t.update(s(null))).toEqual([{ session: 'w', role: 'primary', at: 100, from: 'delivered', to: null }])
  })

  it('a newer escalation (different at) ends the old one first', () => {
    const t = createDeliveryTracker()
    t.update([{ session: 'w', escalation: esc(100, 'delivered') }])
    expect(t.update([{ session: 'w', escalation: esc(200, 'queued') }])).toEqual([
      { session: 'w', role: 'primary', at: 100, from: 'delivered', to: null },
      { session: 'w', role: 'primary', at: 200, from: null, to: 'queued' },
    ])
  })

  it('session leaving the snapshot ends its escalation; malformed escalations are ignored', () => {
    const t = createDeliveryTracker()
    t.update([{ session: 'w', escalation: esc(100, 'queued') }, { session: 'x', escalation: { at: 'no', delivery: 'queued' } }])
    expect(t.update([{ session: 'x', escalation: esc(5, 'lost') }])).toEqual([
      { session: 'w', role: 'primary', at: 100, from: 'queued', to: null },
    ])
  })
})

describe('readLiveSessions', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'smon-evw-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('missing / unparsable / no sessions → null; else the sessions', () => {
    expect(readLiveSessions(join(dir, 'none.json'))).toBeNull()
    writeFileSync(join(dir, 'bad.json'), '{')
    expect(readLiveSessions(join(dir, 'bad.json'))).toBeNull()
    writeFileSync(join(dir, 'x.json'), JSON.stringify({ pid: 1 }))
    expect(readLiveSessions(join(dir, 'x.json'))).toBeNull()
    writeFileSync(join(dir, 'ok.json'), JSON.stringify({ sessions: [{ session: 'a' }] }))
    expect(readLiveSessions(join(dir, 'ok.json'))).toEqual([{ session: 'a' }])
  })
})

describe('startLiveEvents', () => {
  it('emits both kinds per tick; unreadable file (null) and a throwing reader emit nothing', () => {
    const f = fakeWriter()
    let snap: LiveSessionLike[] | null = null
    let boom = false
    const live = startLiveEvents({ writer: f.writer, intervalMs: 60_000, read: () => { if (boom) throw new Error('x'); return snap } })
    live.tick()
    expect(f.emitted).toEqual([])
    snap = [{ session: 'w', role: 'primary', waitingStatus: 'escalated', escalation: esc(7, 'queued') }]
    live.tick()
    expect(f.emitted).toEqual([
      { type: 'waiting.transition', session: 'w', role: 'primary', from: null, to: 'escalated' },
      { type: 'escalation.delivery', session: 'w', role: 'primary', at: 7, from: null, to: 'queued' },
    ])
    boom = true
    expect(() => live.tick()).not.toThrow()
    live.stop()
  })
})

describe('startEventLog', () => {
  const start = {
    sessions: ['w-1'], patterns: ['w-1', 'team-*'], notify: 'mgr', selfWatch: null as string | null,
    selfWatchEscalateTo: undefined as unknown, version: '9.9.9', intervalMs: 60_000,
  }

  it('watch.start payload (wildcards only, notify "" → null, escalateTo rule) and watch.stop once', () => {
    const f = fakeWriter()
    const log = startEventLog({ ...start, strategy: 'x' }, { writer: f.writer, onExit: () => {}, read: () => null, pid: 4242 })
    expect(f.emitted[0]).toEqual({
      type: 'watch.start', daemon: 4242, sessions: ['w-1'], patterns: ['team-*'], notify: 'mgr',
      selfWatch: null, escalateTo: null, strategy: 'x', version: '9.9.9',
    })
    log.stop('signal:SIGTERM')
    log.stop('again')
    expect(f.emitted.slice(1)).toEqual([{ type: 'watch.stop', daemon: 4242, reason: 'signal:SIGTERM' }])

    const g = fakeWriter()
    startEventLog({ ...start, notify: '', selfWatch: 'mgr', selfWatchEscalateTo: 'bad name!' }, { writer: g.writer, onExit: () => {}, read: () => null, pid: 1 }).stop('x')
    expect(g.emitted[0]).toMatchObject({ notify: null, selfWatch: { session: 'mgr', status: 'standby' }, escalateTo: 'mgr' })
    const h = fakeWriter()
    startEventLog({ ...start, selfWatch: 'mgr', selfWatchEscalateTo: 'lead' }, { writer: h.writer, onExit: () => {}, read: () => null, pid: 1 }).stop('x')
    expect(h.emitted[0]).toMatchObject({ escalateTo: 'lead' })
  })

  it("exit hook runs closeSync of the writer and every added closer (a throwing closer doesn't stop the rest)", () => {
    const f = fakeWriter()
    let exitFn: (() => void) | undefined
    const log = startEventLog(start, { writer: f.writer, onExit: (fn) => { exitFn = fn }, read: () => null, pid: 1 })
    const order: string[] = []
    log.addExitCloser(() => { order.push('a'); throw new Error('x') })
    log.addExitCloser(() => order.push('b'))
    exitFn!()
    expect(f.closedSync).toBe(1)
    expect(order).toEqual(['a', 'b'])
    log.stop('x')
  })
})

describe('integration: events land in the day files (real writer, real live file)', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'smon-evw-int-')) })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('watch.start → waiting/escalation from live diffs → watch.stop, flushed by the exit hook (closeSync)', async () => {
    const eventsDir = join(root, 'events')
    const liveDir = join(root, 'live')
    mkdirSync(liveDir)
    const liveFile = join(liveDir, '4242.json')
    const writeLive = (sessions: unknown[]) => writeFileSync(liveFile, JSON.stringify({ schemaVersion: 1, pid: 4242, sessions }))
    const writer = createEventWriter({ dir: eventsDir })
    let exitFn: (() => void) | undefined
    const log = startEventLog(
      { sessions: ['w-1'], patterns: [], notify: 'mgr', selfWatch: null, selfWatchEscalateTo: undefined, version: '0.0.0-test', intervalMs: 3_600_000 },
      { writer, onExit: (fn) => { exitFn = fn }, read: () => readLiveSessions(liveFile), pid: 4242 },
    )
    const w = (state: string | null, e: unknown) => ({ session: 'w-1', role: 'primary', state: state ? 'waiting' : 'working', waitingStatus: state, escalation: e })
    writeLive([w('pending', null)])
    // The log's own poll is 1h; drive the diffs with explicit ticks on the same writer.
    const live = startLiveEvents({ writer, intervalMs: 3_600_000, read: () => readLiveSessions(liveFile) })
    live.tick()
    writeLive([w('escalated', esc(1791624250000, 'queued'))]); live.tick()
    writeLive([w('escalated', esc(1791624250000, 'delivered'))]); live.tick()
    writeLive([w(null, null)]); live.tick()
    live.stop()
    log.stop('shutdown')
    exitFn!() // process 'exit' path: synchronous closeSync

    const evs: any[] = []
    for await (const e of readEvents({ dir: eventsDir })) evs.push(e)
    const brief = evs.map((e) => [e.type, e.from ?? null, e.to ?? null])
    expect(KNOWN_EVENT_TYPES).toContain('escalation.delivery') // @ist/smon-events >= 0.2.0
    expect(brief).toEqual([
      ['watch.start', null, null],
      ['waiting.transition', null, 'pending'],
      ['waiting.transition', 'pending', 'escalated'],
      ['escalation.delivery', null, 'queued'],
      ['escalation.delivery', 'queued', 'delivered'],
      ['waiting.transition', 'escalated', null],
      ['escalation.delivery', 'delivered', null],
      ['watch.stop', null, null],
    ])
    expect(evs[0]).toMatchObject({ v: 1, pid: expect.any(Number), daemon: 4242, sessions: ['w-1'], notify: 'mgr', version: '0.0.0-test' })
    expect(evs[3]).toMatchObject({ session: 'w-1', role: 'primary', at: 1791624250000 })
    expect(writer.stats().droppedInvalid).toBe(0)
  })
})
