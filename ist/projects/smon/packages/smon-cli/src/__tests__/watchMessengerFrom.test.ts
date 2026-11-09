/**
 * Messenger sender per pipeline (smon-approval >= 0.7.0 ApproverOptions.messengerFrom):
 * worker / approve-only groups → smon:watch-<manager>, self-watched manager →
 * smon:<manager>; the process default (setMessengerFrom) is the group sender.
 * Heavy surface mocked; aborts at saveState (after every pipeline is built).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const ABORT = new Error('__abort__')
const approverOptions: any[] = []
const setFromCalls: unknown[] = []
const selfWatchBuilds: Array<(list: string[]) => unknown> = []
const monitorSessions: string[][] = []

vi.mock('@ist/smon-responder', () => ({ respond: vi.fn(), getKeymapFor: vi.fn(), createBasicMessengerDriver: vi.fn(() => ({})) }))
vi.mock('@ist/smon-core', async (orig) => ({
  ...(await orig<typeof import('@ist/smon-core')>()),
  Notifier: class { constructor(_o: any) {} log() {} notify() {} },
  SessionMonitor: class { notifier = { notify: () => {} }; constructor(s: any, o: any) {
    // Live watch: registered sessions live in the monitor's WatchSet (constructor list empty).
    const ws = o?.sessionSource?.watchSet
    monitorSessions.push(ws ? [...ws.explicitRemaining(), ...ws.patterns()] : s)
  } },
}))
vi.mock('@ist/smon-approval', async (orig) => ({
  ...(await orig<typeof import('@ist/smon-approval')>()),
  AutoApproveRules: class { constructor(_p: any) {} },
  Approver: class { botStrategyName = 'none'; constructor(o: any) { approverOptions.push(o) } },
  setMessengerFrom: (x: unknown) => { setFromCalls.push(x) },
}))
vi.mock('../cli/selfWatchController.js', () => ({
  createSelfWatchController: (o: any) => {
    selfWatchBuilds.push(o.build)
    return { session: 'mgr', tick() {}, stop() {}, status: () => 'standby', monitor: () => null }
  },
}))
vi.mock('@ist/smon-audit', () => ({ createAuditLogger: () => ({ record: () => {}, close: () => {} }) }))
vi.mock('@ist/sbot', () => ({ SessionStrategy: class {} }))
vi.mock('@ist/smon-debugger', () => ({ Collector: class {}, Logger: class {} }))
vi.mock('@ist/connection-config', () => ({ getDetectionServer: () => 'ws://local' }))
vi.mock('../cli/config.js', () => ({ loadSmonConfig: () => ({}), KNOWN_APPROVER_CLIS: ['claude', 'codex', 'cursor', 'gemini'] }))
vi.mock('../cli/allow.js', () => ({ loadAllowPatterns: () => [] }))
vi.mock('../cli/logRetention.js', () => ({ startRetention: vi.fn(() => ({ stop: () => {} })) }))
vi.mock('../state/index.js', () => ({
  SMON_CLI_VERSION: 'test', SMON_SAFETY_FEATURES: ['notify-only-marker', 'inbox-prompt-guard', 'session-name-normalization'],
  saveState: vi.fn(() => { throw ABORT }), cleanupState: vi.fn(), takeOwnLogFile: () => undefined,
  listRunningInstances: () => [], findInstancesBySession: () => [], findDuplicateWatchers: () => [], isExplicitlyWatchedElsewhere: () => false,
}))
vi.mock('../cli/patternProvider.js', () => ({
  registerProvidersForSessions: async () => ({ registered: [], fallback: [] }),
  getSessionCliType: () => undefined, extractCanonicalRequest: () => null, resolveApprovalKey: () => null, evaluateStallSignals: () => null,
}))

const { runMonitor } = await import('../cli/watch.js')
const { runImessengerSend } = await import('@ist/smon-core')

const base = {
  strategy: 'gate-only', timeout: '40000', circuitThreshold: '3', circuitWindow: '30000', circuitCooldown: '300000',
  requireVisibleMenu: true, interval: '1500', profile: 'sbot', server: 'ws://local', stallThreshold: '0', dryRun: false, verbose: false,
}

describe('runMonitor — messenger sender per pipeline', () => {
  beforeEach(() => {
    approverOptions.length = 0
    setFromCalls.length = 0
    selfWatchBuilds.length = 0
    monitorSessions.length = 0
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  it('worker group → smon:watch-<manager>; process default = group sender', async () => {
    await expect(runMonitor(['w1'], ['w1'], 'mgr', { ...base })).rejects.toBe(ABORT)
    expect(approverOptions.map((o) => o.messengerFrom)).toEqual(['smon:watch-mgr'])
    expect(setFromCalls).toEqual(['smon:watch-mgr'])
  })

  it('same process: workers + approve-only + self-watch — each Approver gets its own sender', async () => {
    await expect(runMonitor(['w1', 'w2'], ['w1', 'w2'], 'mgr', { ...base, selfWatch: true })).rejects.toBe(ABORT)
    expect(selfWatchBuilds).toHaveLength(1)
    selfWatchBuilds[0](['mgr']) // lock acquired → self-watch pipeline built
    expect(approverOptions.map((o) => o.messengerFrom)).toEqual(['smon:watch-mgr', 'smon:mgr'])
    expect(setFromCalls).toEqual(['smon:watch-mgr']) // never switched to the manager globally
  })

  describe('daemon process env (0.9.1: smon-core notifier spawns inherit it)', () => {
    const keys = ['IST_MESSENGER_FROM', 'IST_MESSENGER_CALLER', 'TMUX'] as const
    let saved: Record<string, string | undefined>
    beforeEach(() => {
      saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
      process.env.IST_MESSENGER_FROM = 'stats-mgr' // inherited from a manager pane
      process.env.IST_MESSENGER_CALLER = 'someone'
      process.env.TMUX = '/tmp/tmux-1000/default,1,0'
    })
    afterEach(() => {
      for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
    })

    it('sets FROM = group sender and CALLER = smon-cli, overwriting inherited values', async () => {
      await expect(runMonitor(['w1'], ['w1'], 'mgr', { ...base, selfWatch: true })).rejects.toBe(ABORT)
      expect(process.env.IST_MESSENGER_FROM).toBe('smon:watch-mgr')
      expect(process.env.IST_MESSENGER_CALLER).toBe('smon-cli')
      // self-watch keeps its own per-call sender (smon-approval overrides per call)
      selfWatchBuilds[0](['mgr'])
      expect(approverOptions[approverOptions.length - 1].messengerFrom).toBe('smon:mgr')
      expect(process.env.IST_MESSENGER_FROM).toBe('smon:watch-mgr')
    })

    it('no -n → smon:watch', async () => {
      await expect(runMonitor(['w1'], ['w1'], undefined, { ...base, role: 'approve' })).rejects.toBe(ABORT)
      expect(process.env.IST_MESSENGER_FROM).toBe('smon:watch')
    })

    it("smon-core's notifier send (runImessengerSend, no env option) inherits the daemon sender", async () => {
      await expect(runMonitor(['w1'], ['w1'], 'mgr', { ...base })).rejects.toBe(ABORT)
      const dir = mkdtempSync(join(tmpdir(), 'smon-from-'))
      try {
        const out = join(dir, 'env.txt')
        const fake = join(dir, 'imessenger')
        writeFileSync(fake, `#!/bin/sh\nprintf '%s|%s' "$IST_MESSENGER_FROM" "$IST_MESSENGER_CALLER" > '${out}'\n`)
        chmodSync(fake, 0o755)
        const r = await runImessengerSend(fake, 'mgr', '[IDLE] w1', 10_000)
        expect(r.exitCode).toBe(0)
        expect(readFileSync(out, 'utf-8')).toBe('smon:watch-mgr|smon-cli')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  it('approve-only group (role approve, no -n) → smon:watch', async () => {
    await expect(runMonitor(['w1'], ['w1'], undefined, { ...base, role: 'approve' })).rejects.toBe(ABORT)
    expect(approverOptions.map((o) => o.messengerFrom)).toEqual(['smon:watch', 'smon:watch'])
  })

  it('manager listed into the approve-only group (--self-watch) → smon:<manager>; workers stay smon:watch-<manager>', async () => {
    await expect(runMonitor(['w1', 'mgr'], ['w1', 'mgr'], 'mgr', { ...base, selfWatch: true })).rejects.toBe(ABORT)
    expect(monitorSessions).toEqual([['w1'], ['mgr']])
    expect(approverOptions.map((o) => o.messengerFrom)).toEqual(['smon:watch-mgr', 'smon:mgr'])
  })

  it('role approve with workers + listed manager: split pipelines, per-session sender', async () => {
    await expect(runMonitor(['w1', 'mgr', 'w2'], ['w1', 'mgr', 'w2'], 'mgr', { ...base, role: 'approve', selfWatch: true })).rejects.toBe(ABORT)
    expect(monitorSessions).toEqual([['w1', 'w2'], ['mgr']])
    // [primary Approver (no primary monitor), approve workers, approve manager]
    expect(approverOptions.map((o) => o.messengerFrom)).toEqual(['smon:watch-mgr', 'smon:watch-mgr', 'smon:mgr'])
  })
})
