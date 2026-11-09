/**
 * End-to-end through runMonitor (only the core monitor / approver / debugger are
 * stubbed; watch sets, claims, stop confirmation, lifetime and shutdown are real):
 *   - HIGH-1: tmux errors / one empty listing → no exit, no notices
 *   - manager stopped (confirmed) → daemon shuts down (exit 0), claims released
 *   - MED-1: no yield while a decision is in flight; claim lost → prompt skipped
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const monitors: { opts: any }[] = []
const notified: { session: string; type: string; message: string }[] = []
const saved: any[] = []
let instances: any[] = []
let tmuxAnswer: () => string[] | null = () => []
let hasAnswer: (n: string) => boolean | null = () => null
let approverImpl: () => Promise<any> = async () => ({ action: 'approved', reason: 'rule', consecutiveApproves: 1 })

vi.mock('@ist/smon-responder', () => ({ respond: vi.fn(), getKeymapFor: vi.fn(), createBasicMessengerDriver: vi.fn(() => ({})) }))
vi.mock('@ist/smon-core', async (orig) => ({
  ...(await orig<typeof import('@ist/smon-core')>()),
  readSessionRegistry: () => [],
  Notifier: class {
    constructor(_o: any) {}
    log(_m: string) {}
    notify(session: string, type: string, message: string) { notified.push({ session, type, message }) }
  },
  SessionMonitor: class {
    notifier = { notify: () => {} }
    constructor(_s: any, o: any) { monitors.push({ opts: o }) }
    async start() {}
    stop() {}
  },
}))
vi.mock('@ist/smon-approval', async (orig) => ({
  ...(await orig<typeof import('@ist/smon-approval')>()),
  AutoApproveRules: class { constructor(_p: any) {} getPatterns() { return [] } replacePatterns() {} },
  Approver: class {
    botStrategyName = 'none'
    constructor(_o: any) {}
    handlePermission() { return approverImpl() }
  },
}))
vi.mock('@ist/sbot', () => ({ SessionStrategy: class {} }))
vi.mock('@ist/smon-debugger', () => ({
  Collector: class { async start() {} stop() {} },
  Logger: class { getLogDir() { return '/x' } getEventFile() { return '/x/e' } logEvent() {} logSnapshot() {} },
}))
vi.mock('@ist/connection-config', () => ({ getDetectionServer: () => 'ws://local' }))
vi.mock('../cli/config.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('../cli/config.js')),
  loadSmonConfig: () => ({}),
}))
vi.mock('../cli/allow.js', () => ({ loadAllowPatterns: () => [] }))
vi.mock('../cli/logRetention.js', () => ({ startRetention: vi.fn(() => ({ stop: () => {} })) }))
vi.mock('../state/index.js', () => ({
  SMON_CLI_VERSION: 'test', SMON_SAFETY_FEATURES: ['notify-only-marker'],
  saveState: vi.fn((s: any) => { saved.push(s) }),
  cleanupState: vi.fn(), takeOwnLogFile: () => undefined,
  listRunningInstances: () => instances,
  findInstancesBySession: () => [], findDuplicateWatchers: () => [], isExplicitlyWatchedElsewhere: () => false,
}))
vi.mock('../cli/patternProvider.js', () => ({
  registerProvidersForSessions: async () => ({ registered: [], fallback: [] }),
  getSessionCliType: () => undefined,
  extractCanonicalRequest: () => null,
  resolveApprovalKey: () => null,
  evaluateStallSignals: () => null,
}))

const { runMonitor } = await import('../cli/watch.js')
const { tmuxIo } = await import('../cli/watchSet.js')
tmuxIo.list = async () => tmuxAnswer()
tmuxIo.has = (n) => hasAnswer(n)

const baseOptions = {
  strategy: 'gate-only', timeout: '40000', circuitThreshold: '3', circuitWindow: '30000',
  circuitCooldown: '300000', requireVisibleMenu: true, interval: '200', profile: 'sbot',
  server: 'ws://local', stallThreshold: '0', dryRun: false, verbose: false,
}
const EVENTS = ['SIGINT', 'SIGTERM', 'SIGUSR1', 'SIGUSR2', 'uncaughtException', 'unhandledRejection'] as const
let before: Map<string, Function[]>
let exits: number[] = []
const tick = (ms = 150) => new Promise((r) => setTimeout(r, ms)) // > lister ttl (interval/2 = 100ms)
const claimFile = (s: string) => join(homedir(), '.ist', 'smon', 'claims', `${s}.lock`)

beforeEach(() => {
  monitors.length = 0; notified.length = 0; saved.length = 0; instances = []; exits = []
  approverImpl = async () => ({ action: 'approved', reason: 'rule', consecutiveApproves: 1 })
  before = new Map(EVENTS.map((e) => [e, process.listeners(e as any).slice()]))
  vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { exits.push(c ?? 0) }) as any)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  // stop the daemon of this test (its SIGTERM handler → shutdown), then drop its listeners
  for (const l of process.listeners('SIGTERM')) if (!before.get('SIGTERM')!.includes(l)) (l as any)()
  for (const e of EVENTS) for (const l of process.listeners(e as any)) if (!before.get(e)!.includes(l)) process.removeListener(e as any, l as any)
  vi.restoreAllMocks()
})

describe('e2e: HIGH-1 — tmux errors never read as "everyone stopped"', () => {
  it('Permission denied / File name too long / EAGAIN (listing null) and one empty listing → no exit, no notices', async () => {
    tmuxAnswer = () => ['ist--e1-mgr', 'ist--e1-w-1']
    hasAnswer = () => null
    await runMonitor([], ['e1-w-*'], 'e1-mgr', { ...baseOptions })
    // the early state (before any await) already carries the registration
    expect(saved[0].entries.patterns[0]).toMatchObject({ pattern: 'e1-w-*', sessions: [] })
    const src = monitors[0].opts.sessionSource
    expect(await src.list()).toEqual(['e1-w-1'])
    expect(notified.map((n) => n.type)).toEqual(['info'])
    notified.length = 0
    tmuxAnswer = () => null // classifyTmuxError → 'error' for all three
    for (let i = 0; i < 3; i++) { await tick(); expect(await src.list()).toBeNull() }
    tmuxAnswer = () => [] // one empty listing after a non-empty one → unknown
    await tick()
    expect(await src.list()).toBeNull()
    await tick(50)
    expect(exits).toEqual([])
    expect(notified).toEqual([])
  })
})

describe('e2e: manager stopped → daemon exits', () => {
  it('missing from 2 listings + has-session confirms → shutdown (exit 0), claims released; unconfirmed → stays', async () => {
    let tmux = ['e2-mgr', 'e2-w']
    tmuxAnswer = () => tmux.map((s) => `ist--${s}`)
    hasAnswer = (n) => tmux.includes(n)
    await runMonitor([], ['e2-w*'], 'e2-mgr', { ...baseOptions })
    const src = monitors[0].opts.sessionSource
    expect(await src.list()).toEqual(['e2-w'])
    expect(existsSync(claimFile('e2-w'))).toBe(true)
    tmux = ['e2-w']
    await tick()
    await src.list() // 1st miss
    await tick(20)
    expect(exits).toEqual([])
    await tick()
    await src.list() // 2nd miss + has-session false → exit
    await tick(50)
    expect(exits).toEqual([0])
    expect(existsSync(claimFile('e2-w'))).toBe(false)
  })
})

describe('e2e: MED-1 — in-flight decision keeps the session; lost claim skips', () => {
  it('earlier owner appears mid-judgment: kept until done, then released; afterwards prompts are skipped', async () => {
    tmuxAnswer = () => ['ist--e3-mgr', 'ist--e3-w']
    hasAnswer = () => true
    await runMonitor([], ['e3-*'], 'e3-mgr', { ...baseOptions })
    const { sessionSource: src, approvalHandler: handler } = monitors[0].opts
    expect(await src.list()).toEqual(['e3-w'])
    let finish!: (v: any) => void
    approverImpl = () => new Promise((r) => { finish = r })
    const pending = handler.handlePermission('e3-w', 'screen', {})
    await tick(20)
    // an earlier registration (live pid) covering e3-w shows up
    instances = [{ pid: process.ppid, sessions: [], notifySession: 'x', startedAt: 0, interval: 1500, entries: { explicit: [], patterns: [{ pattern: 'e3-*', registeredAt: 0, sessions: [] }] } }]
    await tick()
    expect(await src.list()).toEqual(['e3-w']) // not yielded while judging
    finish({ action: 'approved', reason: 'rule', consecutiveApproves: 1 })
    expect((await pending).action).toBe('approved')
    await tick()
    expect(await src.list()).toEqual([])
    expect(notified.at(-1)?.message).toMatch(/owned by smon PID \d+ \(earlier registration\)/)
    approverImpl = async () => ({ action: 'approved', reason: 'rule', consecutiveApproves: 1 })
    const r = await handler.handlePermission('e3-w', 'screen', {})
    expect(r).toMatchObject({ action: 'skipped', reason: 'claim-not-held' })
  })
})
