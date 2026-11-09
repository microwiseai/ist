import { describe, it, expect } from 'vitest'
import { classifyStuck, formatStuckLines, judgingElapsedMs } from '../cli/stuckStatus.js'
import type { StatusJson, StatusJsonInstance, StatusJsonLive } from '../cli/status.js'
import type { MergedLiveSession } from '../cli/liveStatus.js'

const NOW = 1_800_000_000_000
const T = { judgmentTimeoutMs: 120_000, abandonedWaitingMs: 180_000 }

function sess(p: Partial<MergedLiveSession> & { session: string }): MergedLiveSession {
  return {
    role: 'primary', roles: ['primary'], state: 'waiting', waitingSince: NOW - 60_000, waitingStatus: 'pending',
    escalation: null, botJudging: false, approvalInFlightSince: null, approvalElapsedMs: null,
    judgmentTarget: null, longJudgmentNotified: false, lastUpdated: NOW - 1_000, ...p,
  } as MergedLiveSession
}

function live(sessions: MergedLiveSession[], p: Partial<StatusJsonLive> = {}): StatusJsonLive {
  return { file: '/x/live/1.json', fresh: true, staleReason: null, lastUpdated: NOW - 1_000, sessions, preMerge: false, watchedPerState: [], ...p }
}

function inst(pid: number, l: StatusJsonLive | null, p: Partial<StatusJsonInstance> = {}): StatusJsonInstance {
  return {
    pid, alive: true, stateFile: `/x/${pid}.json`, error: null, kind: 'watch', sessions: [], resolvedSessions: [],
    notify: 'mgr', roles: null, selfWatch: null, intervalMs: 3000, mode: 'normal', notifyOnlySource: null,
    strategy: null, strategySource: null, notifyOnlyMarkers: { marked: [], optedOut: [], unreadable: [] },
    startedAt: null, startedAtMs: null, uptimeMs: null, logPath: null, version: null, missingSafetyFeatures: [],
    startedBy: null, live: l, ...p,
  }
}

function report(p: Partial<StatusJson>): StatusJson {
  return {
    schemaVersion: 1, generatedAt: new Date(NOW).toISOString(), filter: { manager: null }, instances: [],
    unmatchedLive: [], unwatched: [], sbotApprover: { trusted: true, workspace: '', setupCommand: '', staleApprovers: [] }, ...p,
  }
}

const esc = (delivery: 'queued' | 'delivered' | 'failed', ago: number) => ({ at: NOW - ago, reason: 'Bash: rm -rf x', file: '/e.txt', delivery })

describe('classifyStuck', () => {
  it('healthy sessions → no items', () => {
    const r = classifyStuck(report({ instances: [inst(1, live([
      sess({ session: 'w-idle', state: 'idle', waitingSince: null, waitingStatus: null }),
      sess({ session: 'w-judge', waitingStatus: 'judging', approvalInFlightSince: NOW - 30_000 }),
      sess({ session: 'w-esc', waitingStatus: 'escalated', escalation: esc('delivered', 60_000) }),
      sess({ session: 'w-pend' }),
    ]))] }), NOW, T)
    expect(r.items).toEqual([])
    expect(r.thresholds).toEqual(T)
  })

  it('undelivered-escalation: failed and queued (no grace, age in label)', () => {
    const r = classifyStuck(report({ instances: [inst(1, live([
      sess({ session: 'w-fail', waitingStatus: 'escalated', escalation: esc('failed', 10_000) }),
      sess({ session: 'w-q', waitingStatus: 'escalated', escalation: esc('queued', 2_000) }),
    ]))] }), NOW, T)
    expect(r.items.map((i) => [i.session, i.category, i.elapsedMs])).toEqual([
      ['w-fail', 'undelivered-escalation', 10_000],
      ['w-q', 'undelivered-escalation', 2_000],
    ])
    expect(r.items[0].reason).toContain('FAILED')
    expect(r.items[1].reason).toContain('queued for 2s')
  })

  it('stuck-judging: over judgmentTimeoutMs only; elapsed falls back to approvalElapsedMs then waitingSince; 0 = off', () => {
    const rep = report({ instances: [inst(1, live([
      sess({ session: 'w-long', waitingStatus: 'judging', approvalInFlightSince: NOW - 150_000, judgmentTarget: 'Bash: npm i' }),
      sess({ session: 'w-ok', waitingStatus: 'judging', approvalInFlightSince: NOW - 119_000 }),
      sess({ session: 'w-el', waitingStatus: 'judging', approvalElapsedMs: 200_000 }),
      sess({ session: 'w-ws', waitingStatus: 'judging', waitingSince: NOW - 130_000 }),
    ]))] })
    const r = classifyStuck(rep, NOW, T)
    expect(r.items.map((i) => [i.session, i.category, i.elapsedMs, i.thresholdMs])).toEqual([
      ['w-el', 'stuck-judging', 200_000, 120_000],
      ['w-long', 'stuck-judging', 150_000, 120_000],
      ['w-ws', 'stuck-judging', 130_000, 120_000],
    ])
    expect(r.items[1].reason).toContain('target: Bash: npm i')
    expect(classifyStuck(rep, NOW, { ...T, judgmentTimeoutMs: 0 }).items).toEqual([])
  })

  it('abandoned: escalated+delivered older than abandonedWaitingMs; 0 = off', () => {
    const rep = report({ instances: [inst(1, live([
      sess({ session: 'w-old', waitingStatus: 'escalated', escalation: esc('delivered', 200_000) }),
      sess({ session: 'w-new', waitingStatus: 'escalated', escalation: esc('delivered', 170_000) }),
    ]))] })
    const r = classifyStuck(rep, NOW, T)
    expect(r.items.map((i) => [i.session, i.category, i.elapsedMs])).toEqual([['w-old', 'abandoned', 200_000]])
    expect(classifyStuck(rep, NOW, { ...T, abandonedWaitingMs: 0 }).items).toEqual([])
  })

  it('orphaned: unwatched waiting, stale live file, dead daemon — not when a fresh daemon lists it', () => {
    const r = classifyStuck(report({
      instances: [
        inst(1, live([sess({ session: 'w-stale', waitingStatus: 'judging', approvalInFlightSince: NOW - 999_000 })], { fresh: false, staleReason: 'not updated for 90s' })),
        inst(2, live([sess({ session: 'w-dead' }), sess({ session: 'w-covered' })], { fresh: false, staleReason: 'pid not alive' }), { alive: false }),
        inst(3, live([sess({ session: 'w-covered', state: 'working', waitingSince: null, waitingStatus: null })])),
      ],
      unwatched: [
        { session: 'w-un', manager: 'mgr', managerSource: 'state', waiting: true, screen: '❯ 1. Yes', listedByDaemonWithoutLive: [7] },
        { session: 'w-quiet', manager: 'mgr', managerSource: 'state', waiting: false, screen: null, listedByDaemonWithoutLive: [] },
      ],
    }), NOW, T)
    expect(r.items.map((i) => [i.session, i.category, i.pid])).toEqual([
      ['w-dead', 'orphaned', 2],
      ['w-stale', 'orphaned', 1],
      ['w-un', 'orphaned', null],
    ])
    expect(r.items[0].reason).toContain('PID 2 is not alive')
    expect(r.items[1].reason).toContain('not updated for 90s')
    expect(r.items[2].reason).toContain('PID 7')
  })

  it('orders by danger: undelivered → orphaned → abandoned → stuck-judging; collectors ignored; unmatchedLive pid parsed', () => {
    const r = classifyStuck(report({
      instances: [
        inst(1, live([
          sess({ session: 'a', waitingStatus: 'judging', approvalInFlightSince: NOW - 500_000 }),
          sess({ session: 'b', waitingStatus: 'escalated', escalation: esc('delivered', 400_000) }),
        ])),
        inst(9, live([sess({ session: 'z', waitingStatus: 'escalated', escalation: esc('failed', 1) })]), { kind: 'collector' }),
      ],
      unmatchedLive: [live([sess({ session: 'c', waitingStatus: 'escalated', escalation: esc('failed', 5_000) })], { file: '/x/live/4242.json' })],
      unwatched: [{ session: 'd', manager: 'mgr', managerSource: 'prefix', waiting: true, screen: null, listedByDaemonWithoutLive: [] }],
    }), NOW, T)
    expect(r.items.map((i) => `${i.category}:${i.session}:${i.pid}`)).toEqual([
      'undelivered-escalation:c:4242', 'orphaned:d:null', 'abandoned:b:1', 'stuck-judging:a:1',
    ])
  })

  it('judgingElapsedMs prefers approvalInFlightSince', () => {
    expect(judgingElapsedMs(sess({ session: 'x', approvalInFlightSince: NOW - 5_000, approvalElapsedMs: 1, waitingSince: NOW - 9_000 }), NOW)).toBe(5_000)
    expect(judgingElapsedMs(sess({ session: 'x', waitingSince: null }), NOW)).toBeNull()
  })
})

describe('formatStuckLines', () => {
  it('none / items with label + elapsed + reason', () => {
    expect(formatStuckLines({ thresholds: { judgmentTimeoutMs: 0, abandonedWaitingMs: 180_000 }, items: [] }, 'mgr')).toEqual([
      '=== Stuck waiting sessions of mgr (judgmentTimeoutMs off, abandonedWaitingMs 3m 0s) ===',
      '  no stuck sessions',
    ])
    const lines = formatStuckLines({ thresholds: T, items: [
      { session: 'w1', pid: 12, category: 'stuck-judging', elapsedMs: 150_000, thresholdMs: 120_000, reason: 'r1', waitingStatus: 'judging' },
      { session: 'w2', pid: null, category: 'orphaned', elapsedMs: null, thresholdMs: null, reason: 'r2', waitingStatus: null },
    ] })
    expect(lines.slice(1)).toEqual(['  w1 (PID 12) [stuck-judging] 2m 30s — r1', '  w2 [orphaned] elapsed unknown — r2'])
  })
})
