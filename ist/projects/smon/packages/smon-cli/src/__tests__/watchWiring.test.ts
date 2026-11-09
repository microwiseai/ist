/**
 * L-a lightweight wiring test: runMonitor must construct the Approver with an
 * injected `structuredResponder` (WS4 gate-d). We mock the whole heavy surface,
 * capture the Approver options, and abort right after construction by throwing
 * from the SessionMonitor constructor.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const ABORT = new Error('__abort_after_approver__')

// Capture Approver options / instances.
const approverOptions: any[] = []
const approverInstances: any[] = []

// SessionMonitor constructions; the Nth construction (1-based) throws ABORT.
const monitors: { sessions: string[]; opts: any; self: any }[] = []
let monitorThrowAt = 1

// saveState is reached right after all monitors + self-watch controller are
// built: capture the state and abort there (before debugger/timers/signals).
const savedStates: any[] = []
const notified: { session: string; type: string; message: string }[] = []
let tmuxNow: string[] = []

// Responder mocks — buildStructuredResponder (REAL, from watch.ts) composes these.
const fakeKeymap = { id: 'claude-fallback' }
const fakeDriver = { id: 'driver' }
const respondMock = vi.fn(async () => ({ ok: true, ops: [] }))
const getKeymapForMock = vi.fn(() => fakeKeymap)
const createDriverMock = vi.fn(() => fakeDriver)

vi.mock('@ist/smon-responder', () => ({
  respond: respondMock,
  getKeymapFor: getKeymapForMock,
  createBasicMessengerDriver: createDriverMock,
}))

vi.mock('@ist/smon-core', async (orig) => ({
  // Real pure helpers (normalizeSessionName, isPromptScreen, …); heavy classes stubbed.
  ...(await orig<typeof import('@ist/smon-core')>()),
  // Running sessions seen by the live watch (no real tmux in tests).
  listTmuxSessions: async () => tmuxNow.map((s) => `ist--${s}`),
  readSessionRegistry: () => [],
  Notifier: class {
    constructor(_o: any) {}
    log(_m: string) {}
    notify(session: string, type: string, message: string) { notified.push({ session, type, message }) }
  },
  SessionMonitor: class {
    notifier = { notify: (session: string, type: string, message: string) => { notified.push({ session, type, message }) } }
    constructor(s: any, o: any) {
      // Live watch: registered sessions live in the monitor's WatchSet (constructor list empty).
      const ws = o?.sessionSource?.watchSet
      monitors.push({ sessions: ws ? [...ws.explicitRemaining(), ...ws.patterns()] : s, opts: o, self: this })
      if (monitors.length >= monitorThrowAt) throw ABORT
    }
  },
}))

vi.mock('@ist/smon-approval', async (orig) => ({
  // Real, pure escalation-detail helpers (parse/format); heavy classes stubbed.
  ...(await orig<typeof import('@ist/smon-approval')>()),
  AutoApproveRules: class { constructor(_p: any) {} },
  Approver: class {
    botStrategyName = 'none'
    nextResult: any = { action: 'escalated', reason: 'no-match', consecutiveApproves: 0 }
    handlePermission = vi.fn(async () => this.nextResult)
    constructor(opts: any) { approverOptions.push(opts); approverInstances.push(this) }
  },
}))

// Audit sink: capture logger options + records (never the real ~/.ist/smon/audit).
const auditLoggerOpts: any[] = []
const auditRecords: any[] = []
vi.mock('@ist/smon-audit', async (orig) => ({
  ...(await orig<typeof import('@ist/smon-audit')>()),
  createAuditLogger: vi.fn((o: any) => {
    auditLoggerOpts.push(o)
    return { record: (e: any) => auditRecords.push(e), close: () => {} }
  }),
}))

vi.mock('@ist/sbot', () => ({ SessionStrategy: class {}, }))
vi.mock('@ist/smon-debugger', () => ({ Collector: class {}, Logger: class {} }))
vi.mock('@ist/connection-config', () => ({ getDetectionServer: () => 'ws://local' }))

vi.mock('../cli/config.js', () => ({
  loadSmonConfig: () => ({}),
  KNOWN_APPROVER_CLIS: ['claude', 'codex', 'cursor', 'gemini'],
}))
vi.mock('../cli/allow.js', () => ({ loadAllowPatterns: () => [] }))
// Retention must never run against the real ~/.ist/smon (also SMON_LOG_RETENTION_DAYS=0 in vitest env).
vi.mock('../cli/logRetention.js', () => ({ startRetention: vi.fn(() => ({ stop: () => {} })) }))
vi.mock('../state/index.js', () => ({
  SMON_CLI_VERSION: 'test', SMON_SAFETY_FEATURES: ['notify-only-marker', 'inbox-prompt-guard', 'session-name-normalization'],
  saveState: vi.fn((s: any) => { savedStates.push(s); throw ABORT }),
  cleanupState: vi.fn(), takeOwnLogFile: () => undefined, listRunningInstances: () => [],
  findInstancesBySession: () => [], findDuplicateWatchers: () => [], isExplicitlyWatchedElsewhere: () => false,
}))
vi.mock('../cli/patternProvider.js', () => ({
  registerProvidersForSessions: async () => ({ registered: [], fallback: [] }),
  getSessionCliType: () => undefined,
  extractCanonicalRequest: () => null,
  resolveApprovalKey: () => null,
  evaluateStallSignals: () => null,
}))

const { runMonitor, roleStartupWarnings } = await import('../cli/watch.js')
const { tmuxIo } = await import('../cli/watchSet.js')
tmuxIo.list = async () => tmuxNow.map((s) => `ist--${s}`)
tmuxIo.has = (n: string) => tmuxNow.includes(n)
const { planRoles } = await import('../cli/roles.js')
const { watchingSessions } = await vi.importActual<typeof import('../state/index.js')>('../state/index.js')

describe('QA MED-7 (daemon mode): role warnings for the launching terminal', () => {
  it('approve-only sessions and --self-watch each produce a warning; plain both → none', () => {
    const approve = roleStartupWarnings(planRoles({ sessions: ['w1'], patterns: [], role: 'approve', selfWatch: false }))
    expect(approve).toHaveLength(1)
    expect(approve[0]).toMatch(/^\[WARN\] role approve \[w1\]: .*NOT sent to anyone/)
    const self = roleStartupWarnings(planRoles({ sessions: ['w1'], patterns: [], role: 'both', notifySession: 'mgr', selfWatch: true }))
    expect(self).toEqual([expect.stringMatching(/^\[WARN\] --self-watch: mgr \(the notify target\) will also be watched — rules \+ bot per --strategy.*'imessenger key <S> …' choosing a persistent-grant \/ exit option on S's screen.*'imessenger approve <S> N' \(N ≥ 2\) and 'tmux send-keys' always go to the human/)])
    expect(roleStartupWarnings(planRoles({ sessions: ['w1'], patterns: [], role: 'both', notifySession: 'mgr', selfWatch: false }))).toEqual([])
  })
})

const baseOptions = {
  strategy: 'gate-only', // no bot → simplest path to the Approver
  timeout: '40000',
  circuitThreshold: '3',
  circuitWindow: '30000',
  circuitCooldown: '300000',
  requireVisibleMenu: true,
  interval: '1500',
  profile: 'sbot',
  server: 'ws://local',
  stallThreshold: '0',
  dryRun: false,
  verbose: false,
}

describe('runMonitor wiring — structuredResponder injection', () => {
  beforeEach(() => {
    approverOptions.length = 0
    monitors.length = 0
    monitorThrowAt = 1
    vi.clearAllMocks()
    getKeymapForMock.mockReturnValue(fakeKeymap)
    createDriverMock.mockReturnValue(fakeDriver)
    respondMock.mockResolvedValue({ ok: true, ops: [] })
  })

  it('constructs the Approver with a structuredResponder built over the real driver', async () => {
    await expect(runMonitor(['worker'], ['worker'], 'mgr', { ...baseOptions })).rejects.toBe(ABORT)

    expect(approverOptions).toHaveLength(1)
    const opts = approverOptions[0]
    expect(typeof opts.structuredResponder).toBe('function')
    // passbook (ApproverOptions.passbookFor, smon-approval >= 0.6.6): per-session view + identity
    expect(typeof opts.passbookFor).toBe('function')
    const pb = opts.passbookFor('worker')
    expect(pb.identity).toMatchObject({ name: 'worker' })
    expect(typeof pb.passbook.judge).toBe('function')
    expect(typeof pb.passbookContext.hashFile).toBe('function')

    // One driver built for the watch.
    expect(createDriverMock).toHaveBeenCalledTimes(1)

    // The injected callback composes respond(session, response, getKeymapFor(cli), driver).
    const response = { kind: 'select', index: 2 }
    const out = await opts.structuredResponder('worker', response, 'claude')
    expect(getKeymapForMock).toHaveBeenCalledWith('claude')
    expect(respondMock).toHaveBeenCalledWith('worker', response, fakeKeymap, fakeDriver)
    expect(out).toEqual({ ok: true, ops: [] })
  })
})

describe('runMonitor wiring — session roles / self-watch', () => {
  beforeEach(() => {
    approverOptions.length = 0
    approverInstances.length = 0
    monitors.length = 0
    savedStates.length = 0
    vi.clearAllMocks()
  })

  it('role approve without -n: no primary monitor; one approve-only monitor (gate-only, dry-run notifier, no capture)', async () => {
    monitorThrowAt = 99
    await expect(runMonitor(['w1'], ['w1'], undefined, { ...baseOptions, role: 'approve' })).rejects.toBe(ABORT)

    expect(monitors).toHaveLength(1)
    const { sessions, opts } = monitors[0]
    expect(sessions).toEqual(['w1'])
    expect(opts.dryRun).toBe(true)
    expect(opts.promptCapture.captureOptions).toBe(false) // inert capturer: episode hook only
    expect(opts.notifyIdle).toBe(false)
    expect(opts.stallThreshold).toBe(0)
    expect(opts.patterns).toBeUndefined()

    // The approve-only Approver is gate-only (never a bot).
    const approveOpts = approverOptions[approverOptions.length - 1]
    expect(approveOpts.entryLevel).toBe('gate-only')

    // State: approve-only daemon, no notify target, self-watch absent.
    // Live watch: nothing is watched before the first listing; w1 is a registered explicit entry.
    // On disk `sessions` also lists it for 0.10.4 readers (MED-A); watching = none.
    expect(watchingSessions(savedStates[0])).toEqual([])
    expect(savedStates[0].sessions).toEqual(['w1'])
    expect(savedStates[0].entries.explicit.map((e: any) => e.session)).toEqual(['w1'])
    expect(savedStates[0].notifySession).toBe('')
    expect(savedStates[0].roles).toEqual({ primary: null, approve: ['w1'] })
  })

  it('role approve handler: a non-approved result is swallowed as a silent skip; approved passes', async () => {
    monitorThrowAt = 1
    await expect(runMonitor(['w1'], ['w1'], undefined, { ...baseOptions, role: 'approve' })).rejects.toBe(ABORT)
    const handler = monitors[0].opts.approvalHandler
    const inner = approverInstances[approverInstances.length - 1]

    const skipped = await handler.handlePermission('w1', 'screen', {})
    expect(skipped.action).toBe('skipped')
    expect(skipped.reason).toMatch(/^approve-only:escalated:/)

    inner.nextResult = { action: 'approved', reason: 'rule', consecutiveApproves: 1 }
    const ok = await handler.handlePermission('w1', 'screen', {})
    expect(ok.action).toBe('approved')
  })

  it('default (no flag): -n manager is NOT self-watched — no keys to the manager session', async () => {
    monitorThrowAt = 99
    await expect(runMonitor(['w1'], ['w1'], 'mgr', { ...baseOptions })).rejects.toBe(ABORT)
    expect(monitors.map((m) => m.sessions)).toEqual([['w1']])
    // Live watch: nothing is watched before the first listing; w1 is a registered explicit entry.
    // On disk `sessions` also lists it for 0.10.4 readers (MED-A); watching = none.
    expect(watchingSessions(savedStates[0])).toEqual([])
    expect(savedStates[0].sessions).toEqual(['w1'])
    expect(savedStates[0].entries.explicit.map((e: any) => e.session)).toEqual(['w1'])
    expect(savedStates[0].roles).toEqual({ primary: 'both', approve: [] })
  })

  it('--self-watch (opt-in): primary monitor for workers only; manager self-watch planned (standby until lock)', async () => {
    monitorThrowAt = 99
    await expect(runMonitor(['w1'], ['w1'], 'mgr', { ...baseOptions, selfWatch: true })).rejects.toBe(ABORT)

    expect(monitors).toHaveLength(1) // self-watch monitor is built only after the lock is acquired
    expect(monitors[0].sessions).toEqual(['w1'])
    expect(monitors[0].opts.notifySession).toBe('mgr')
    // Live watch: nothing is watched before the first listing; w1 is a registered explicit entry.
    // On disk `sessions` also lists it for 0.10.4 readers (MED-A); watching = none.
    expect(watchingSessions(savedStates[0])).toEqual([])
    expect(savedStates[0].sessions).toEqual(['w1'])
    expect(savedStates[0].entries.explicit.map((e: any) => e.session)).toEqual(['w1'])
    expect(savedStates[0].roles).toEqual({ primary: 'both', approve: [], selfWatch: { session: 'mgr', status: 'standby' } })
  })

  it('--no-self-watch (compat): no self-watch controller', async () => {
    monitorThrowAt = 99
    await expect(runMonitor(['w1'], ['w1'], 'mgr', { ...baseOptions, selfWatch: false })).rejects.toBe(ABORT)
    expect(savedStates[0].roles).toEqual({ primary: 'both', approve: [] })
  })

  it('QA MED-4: manager in the session list (e.g. startup wildcard expansion) WITHOUT --self-watch → not watched at all', async () => {
    monitorThrowAt = 99
    await expect(runMonitor(['w1', 'mgr'], ['w1', 'mgr'], 'mgr', { ...baseOptions })).rejects.toBe(ABORT)
    expect(monitors.map((m) => m.sessions)).toEqual([['w1']])
    // Live watch: nothing is watched before the first listing; w1 is a registered explicit entry.
    // On disk `sessions` also lists it for 0.10.4 readers (MED-A); watching = none.
    expect(watchingSessions(savedStates[0])).toEqual([])
    expect(savedStates[0].sessions).toEqual(['w1'])
    expect(savedStates[0].entries.explicit.map((e: any) => e.session)).toEqual(['w1'])
    expect(savedStates[0].roles).toEqual({ primary: 'both', approve: [] })
    // also under role approve
    monitors.length = 0
    savedStates.length = 0
    await expect(runMonitor(['w1', 'mgr'], ['w1', 'mgr'], 'mgr', { ...baseOptions, role: 'approve' })).rejects.toBe(ABORT)
    expect(monitors.map((m) => m.sessions)).toEqual([['w1']])
  })

  it('manager listed WITH --self-watch: moved to an approve-only monitor, never notifies itself', async () => {
    monitorThrowAt = 99
    await expect(runMonitor(['w1', 'mgr'], ['w1', 'mgr'], 'mgr', { ...baseOptions, selfWatch: true })).rejects.toBe(ABORT)
    expect(monitors.map((m) => m.sessions)).toEqual([['w1'], ['mgr']])
    expect(monitors[1].opts.dryRun).toBe(true)
    expect(savedStates[0].roles).toEqual({ primary: 'both', approve: ['mgr'] })
  })

  it('--notify-only also blocks keys in the approve-only group', async () => {
    monitorThrowAt = 99
    await expect(runMonitor(['w1', 'mgr'], ['w1', 'mgr'], 'mgr', { ...baseOptions, selfWatch: true, notifyOnly: true })).rejects.toBe(ABORT)
    expect(monitors[1].sessions).toEqual(['mgr'])
    expect(monitors[1].opts.notifyOnly('mgr')).toBe(true)
  })

  it('QA MED-5: role notify sends keys to NO session — listed manager excluded, self-watch ignored', async () => {
    monitorThrowAt = 99
    await expect(runMonitor(['w1', 'mgr'], ['w1', 'mgr'], 'mgr', { ...baseOptions, role: 'notify', selfWatch: true })).rejects.toBe(ABORT)
    expect(monitors.map((m) => m.sessions)).toEqual([['w1']])
    for (const m of monitors) for (const s of m.sessions) expect(m.opts.notifyOnly(s)).toBe(true)
    expect(savedStates[0].roles).toEqual({ primary: 'notify', approve: [] })
  })

  it('QA MED-7: approve-only pipelines warn at startup and log every notice they swallow', async () => {
    monitorThrowAt = 99
    const logs: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((m?: unknown) => { logs.push(String(m)) })
    try {
      await expect(runMonitor(['w1'], ['w1'], undefined, { ...baseOptions, role: 'approve' })).rejects.toBe(ABORT)
      expect(logs.some((l) => l.startsWith('[WARN] role approve [w1]: escalations, circuit-breaker trips') && l.includes('NOT sent'))).toBe(true)

      // monitor's own dry-run notifier (safety net / session ended …)
      monitors[0].self.notifier.notify('w1', 'stopped', 'Session terminated')
      expect(logs).toContain('[WARN] [APPROVE-ONLY not sent] STOPPED w1: Session terminated')
      // approver's notifier (circuit breaker …)
      approverOptions[approverOptions.length - 1].notifier.notify('w1', 'escalation', 'Circuit breaker open\nmore')
      expect(logs).toContain('[WARN] [APPROVE-ONLY not sent] ESCALATION w1: Circuit breaker open')
      // the original notifier still runs afterwards (log + dry-run, no send)
      expect(notified.some((n) => n.type === 'escalation' && n.session === 'w1')).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })

  it('role notify: primary monitor runs notify-only', async () => {
    monitorThrowAt = 99
    const options: Record<string, any> = { ...baseOptions, role: 'notify' }
    await expect(runMonitor(['w1'], ['w1'], 'mgr', options)).rejects.toBe(ABORT)
    expect(options.notifyOnly).toBe(true)
    expect(monitors[0].sessions).toEqual(['w1'])
    expect(savedStates[0].roles.primary).toBe('notify')
  })
})

describe('runMonitor wiring — audit enablement (explicitly on)', () => {
  beforeEach(() => { monitors.length = 0; auditLoggerOpts.length = 0; monitorThrowAt = 99; savedStates.length = 0 })

  it('audit is enabled unless SMON_AUDIT_DISABLED is set (test env disables it globally)', async () => {
    const saved = process.env.SMON_AUDIT_DISABLED
    try {
      delete process.env.SMON_AUDIT_DISABLED
      await expect(runMonitor(['w1'], ['w1'], 'mgr', { ...baseOptions })).rejects.toBe(ABORT)
      expect(auditLoggerOpts.at(-1)).toEqual({ enabled: true })
      process.env.SMON_AUDIT_DISABLED = '1'
      await expect(runMonitor(['w1'], ['w1'], 'mgr', { ...baseOptions })).rejects.toBe(ABORT)
      expect(auditLoggerOpts.at(-1)).toEqual({ enabled: false })
    } finally {
      if (saved === undefined) delete process.env.SMON_AUDIT_DISABLED
      else process.env.SMON_AUDIT_DISABLED = saved
    }
  })
})

describe('runMonitor wiring — audit dedupe resets when the waiting episode ends (MED2)', () => {
  beforeEach(() => { monitors.length = 0; approverInstances.length = 0; auditRecords.length = 0; monitorThrowAt = 99; savedStates.length = 0 })

  const skip = { action: 'skipped', reason: 'Already escalated (waiting for manual handling)', consecutiveApproves: 0 }
  const SCREEN = 'Bash command\n  rm -rf build\nDo you want to proceed?\n❯ 1. Yes\n  2. No'

  it('primary monitor: duplicate suppressed within an episode, recorded again after resetEpisode', async () => {
    await expect(runMonitor(['w1'], ['w1'], 'mgr', { ...baseOptions })).rejects.toBe(ABORT)
    const { opts } = monitors[0]
    approverInstances[0].nextResult = skip
    await opts.approvalHandler.handlePermission('w1', SCREEN, { consecutiveApproves: 0 })
    await opts.approvalHandler.handlePermission('w1', SCREEN, { consecutiveApproves: 0 })
    expect(auditRecords).toHaveLength(1)
    // Monitor ends the episode (session left 'waiting' / non-prompt screen).
    opts.promptCapture.resetEpisode('w1')
    await opts.approvalHandler.handlePermission('w1', SCREEN, { consecutiveApproves: 0 })
    expect(auditRecords).toHaveLength(2)
  })

  it('approve-only monitor (capture off): inert capturer still resets the dedupe', async () => {
    await expect(runMonitor(['w1'], ['w1'], undefined, { ...baseOptions, role: 'approve' })).rejects.toBe(ABORT)
    const { opts } = monitors[0]
    expect(opts.promptCapture.onWaiting('w1', SCREEN, 'prompt')).toBeNull() // stores nothing
    const approver = approverInstances.at(-1)
    approver.nextResult = { action: 'approved', reason: 'tierD:rule:^ls', consecutiveApproves: 1 }
    // approve-only handler swallows non-approved results as a silent skip; use approved → always recorded.
    await opts.approvalHandler.handlePermission('w1', SCREEN, { consecutiveApproves: 0 })
    approver.nextResult = skip
    await opts.approvalHandler.handlePermission('w1', SCREEN, { consecutiveApproves: 0 })
    await opts.approvalHandler.handlePermission('w1', SCREEN, { consecutiveApproves: 0 })
    const n = auditRecords.length
    opts.promptCapture.resetEpisode('w1')
    await opts.approvalHandler.handlePermission('w1', SCREEN, { consecutiveApproves: 0 })
    expect(auditRecords.length).toBe(n + 1)
  })
})

describe('runMonitor wiring — pattern-based live watch (sessionSource)', () => {
  beforeEach(() => { monitors.length = 0; monitorThrowAt = 99; savedStates.length = 0; notified.length = 0 })

  it('monitor follows running sessions every poll: new match added, stopped removed at once, one-line notices to the manager', async () => {
    tmuxNow = ['mgr', 'w-1']
    await expect(runMonitor([], ['w-*'], 'mgr', { ...baseOptions })).rejects.toBe(ABORT)
    const { opts } = monitors[0]
    expect(opts.sessionSourceIntervalMs).toBe(0)
    expect(opts.sessionRemoveAfterMisses).toBe(1)
    expect(opts.patterns).toBeUndefined()
    expect(opts.expandPatternFn).toBeUndefined()
    const src = opts.sessionSource
    expect(await src.list()).toEqual(['w-1'])
    tmuxNow = ['mgr', 'w-1', 'w-2']
    await new Promise((r) => setTimeout(r, 600)) // past the shared listing cache
    expect((await src.list()).sort()).toEqual(['w-1', 'w-2'])
    tmuxNow = ['mgr', 'w-2']
    await new Promise((r) => setTimeout(r, 600))
    expect(await src.list()).toEqual(['w-2'])
    expect(notified.map((n) => `${n.type} ${n.session}: ${n.message}`)).toEqual([
      "info w-1: watch: added (pattern 'w-*') — running and matching",
      "info w-2: watch: added (pattern 'w-*') — running and matching",
      "stopped w-1: Session terminated — removed from watch (pattern 'w-*')",
    ])
    // the state written on each change records registration + per-pattern sessions
    const last = savedStates.at(-1)
    expect(last.sessions).toEqual(['w-2'])
    expect(last.entries.patterns).toEqual([{ pattern: 'w-*', registeredAt: expect.any(Number), sessions: ['w-2'] }])
    monitors[0].opts.sessionSource.watchSet.releaseAll()
  })
})
