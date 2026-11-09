/**
 * runMonitor wiring for notify-only: the same policy reaches the Approver
 * (keystrokes) and the SessionMonitor (inbox), the bot is never built, the
 * mode is logged at startup and saved for `smon status`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const ABORT = new Error('__abort_after_monitor__')
const approverOptions: any[] = []
const monitorOptions: any[] = []
const smonConfig: Record<string, unknown> = {}
// Abort the run right after state is saved (before the debugger/monitor start).
const saveState = vi.fn(() => { throw ABORT })
const sessionStrategyCtor = vi.fn()
const notices: any[][] = []
const trustState: { trusted: boolean | null } = { trusted: true }

vi.mock('@ist/smon-responder', () => ({ respond: vi.fn(), getKeymapFor: vi.fn(), createBasicMessengerDriver: vi.fn(() => ({})) }))
vi.mock('@ist/smon-core', async (orig) => ({
  // Real pure helpers (normalizeSessionName, isPromptScreen, …); heavy classes stubbed.
  ...(await orig<typeof import('@ist/smon-core')>()),
  Notifier: class { constructor(_o: any) {} log() {} notify(...a: any[]) { notices.push(a); return null } },
  SessionMonitor: class { constructor(_s: any, o: any) { monitorOptions.push(o) } },
}))
vi.mock('@ist/smon-approval', async (orig) => ({
  ...(await orig<typeof import('@ist/smon-approval')>()),
  AutoApproveRules: class { constructor(_p: any) {} },
  Approver: class { botStrategyName = 'none'; constructor(o: any) { approverOptions.push(o) } },
}))
vi.mock('@ist/sbot', () => ({ SessionStrategy: class { constructor(o: any) { sessionStrategyCtor(o) } } }))
// Hermetic approver setup check (no real ~/.claude.json / tmux).
vi.mock('../cli/approverTrust.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('../cli/approverTrust.js')),
  readApproverTrust: () => ({ trusted: trustState.trusted, workspace: '/ws' }),
  listApproverPanes: () => [],
}))
vi.mock('@ist/smon-debugger', () => ({
  Collector: class { start() {} stop() {} },
  Logger: class { getLogDir() { return '/tmp' } getEventFile() { return '/tmp/x' } },
}))
vi.mock('@ist/connection-config', () => ({ getDetectionServer: () => 'ws://local' }))
vi.mock('@ist/smon-audit', () => ({ createAuditLogger: () => ({ record: () => {} }) }))
vi.mock('../cli/config.js', async () => ({ ...(await vi.importActual<Record<string, unknown>>('../cli/config.js')), loadSmonConfig: () => smonConfig, KNOWN_APPROVER_CLIS: ['claude'] }))
vi.mock('../cli/allow.js', () => ({ loadAllowPatterns: () => [] }))
// Retention must never run against the real ~/.ist/smon (also SMON_LOG_RETENTION_DAYS=0 in vitest env).
vi.mock('../cli/logRetention.js', () => ({ startRetention: vi.fn(() => ({ stop: () => {} })) }))
vi.mock('../state/index.js', () => ({
  SMON_CLI_VERSION: 'test', SMON_SAFETY_FEATURES: ['notify-only-marker', 'inbox-prompt-guard', 'session-name-normalization'], saveState, cleanupState: vi.fn(), takeOwnLogFile: () => undefined, listRunningInstances: () => [], findInstancesBySession: () => [], findDuplicateWatchers: () => [], isExplicitlyWatchedElsewhere: () => false }))
vi.mock('../cli/patternProvider.js', () => ({
  registerProvidersForSessions: async () => ({ registered: [], fallback: [] }),
  getSessionCliType: () => undefined,
  extractCanonicalRequest: () => null,
  resolveApprovalKey: () => null,
  evaluateStallSignals: () => null,
}))
// Marker reads go through the real module but against a non-existent HOME file.
vi.mock('os', async (orig) => ({ ...(await orig<typeof import('os')>()), homedir: () => '/nonexistent-smon-test-home' }))

const { runMonitor, applyNotifyOnlyStrategyAlias, approvePipelineLiveRole } = await import('../cli/watch.js')

const base = {
  strategy: 'gate-then-bot', timeout: '40000', circuitThreshold: '3', circuitWindow: '30000',
  circuitCooldown: '300000', requireVisibleMenu: true, interval: '1500', profile: 'sbot',
  server: 'ws://local', stallThreshold: '0', dryRun: false, verbose: false,
}

let logs: string[] = []
async function run(opts: Record<string, unknown>) {
  await runMonitor(['exp'], ['exp'], 'mgr', { ...base, ...opts }).catch((e) => { if (e !== ABORT) throw e })
}

describe('notify-only wiring', () => {
  beforeEach(() => {
    approverOptions.length = 0
    monitorOptions.length = 0
    for (const k of Object.keys(smonConfig)) delete smonConfig[k]
    saveState.mockClear()
    saveState.mockImplementation(() => { throw ABORT })
    sessionStrategyCtor.mockClear()
    logs = []
    vi.spyOn(console, 'log').mockImplementation((m?: unknown) => { logs.push(String(m)) })
    vi.spyOn(process, 'on').mockImplementation(() => process)
  })

  it('--notify-only: same policy to Approver + Monitor, gate-only (no bot built), logged + saved', async () => {
    await run({ notifyOnly: true })
    const a = approverOptions[0]
    expect(a.notifyOnly('exp')).toBe(true)
    expect(a.notifyOnly('someone-else')).toBe(false) // CLI scope = watched sessions only
    expect(a.entryLevel).toBe('gate-only')
    expect(sessionStrategyCtor).not.toHaveBeenCalled()
    // Fire points (KeySender, inbox delivery) use the UNCACHED check.
    // (the Approver's fire check additionally blocks keys when the claim is not held)
    expect(monitorOptions[0].notifyOnly('=ist--exp:')).toBe(true)
    expect(monitorOptions[0].notifyOnly('someone-else')).toBe(false)
    expect(a.notifyOnlyAtFire('=ist--exp:')).toBe(true) // aliases normalized
    expect(a.notifyOnlyAtFire('someone-else')).toBe(false)
    // Inbox prompt guard detector is wired (prompt → hold, idle box → deliver).
    const detect = monitorOptions[0].inboxPromptDetector as (s: string) => boolean
    const rule = '─'.repeat(60)
    expect(detect([rule, ' Bash command', '   rm x', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel · Tab to amend'].join('\n'))).toBe(true)
    expect(detect(['● done', rule, '❯\u00a0', rule, '  ? for shortcuts'].join('\n'))).toBe(false)
    expect(logs.some((l) => l.startsWith('Mode:     NOTIFY-ONLY (cli)'))).toBe(true)
    expect((saveState.mock.calls.at(-1) as any[])[0].notifyOnly).toBe('cli')
  })

  it("--strategy notify-only is an alias", () => {
    const o: Record<string, unknown> = { strategy: 'notify-only' }
    expect(applyNotifyOnlyStrategyAlias(o)).toBe(true)
    expect(o).toEqual({ strategy: 'gate-only', notifyOnly: true })
    const n: Record<string, unknown> = { strategy: 'gate-then-bot' }
    expect(applyNotifyOnlyStrategyAlias(n)).toBe(false)
    expect(n.strategy).toBe('gate-then-bot')
  })

  it('config notifyOnly=true → notify-only for watched sessions (source config)', async () => {
    smonConfig.notifyOnly = true
    await run({})
    expect(approverOptions[0].notifyOnly('exp')).toBe(true)
    expect((saveState.mock.calls.at(-1) as any[])[0].notifyOnly).toBe('config')
    expect(logs.some((l) => l.startsWith('Mode:     NOTIFY-ONLY (config)'))).toBe(true)
  })

  it('default → normal, bot still built for gate-then-bot', async () => {
    await run({})
    expect(approverOptions[0].notifyOnly('exp')).toBe(false)
    expect(approverOptions[0].entryLevel).toBe('gate-then-bot')
    expect(sessionStrategyCtor).toHaveBeenCalledTimes(1)
    expect((saveState.mock.calls.at(-1) as any[])[0].notifyOnly).toBe(false)
    expect(logs.some((l) => l.startsWith('Mode:     normal'))).toBe(true)
  })

  it('sbot approver untrusted + bot strategy → ONE manager notice naming `sbot approver-setup`; nothing written', async () => {
    notices.length = 0
    trustState.trusted = false
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await run({})
      expect(notices).toHaveLength(1)
      expect(notices[0][0]).toBe('sbot-approver')
      expect(notices[0][1]).toBe('warning')
      expect(notices[0][2]).toMatch(/NOT trusted.*sbot approver-setup/)
      expect(err.mock.calls.some((c) => String(c[0]).includes('sbot approver-setup'))).toBe(true)
      notices.length = 0
      await run({ strategy: 'gate-only' })
      expect(notices).toHaveLength(0)
    } finally {
      trustState.trusted = true
    }
  })

  it('longJudgmentNoticeMs reaches the SessionMonitor (0 = off); absent → core default', async () => {
    monitorOptions.length = 0
    await run({ longJudgmentNoticeMs: 0, longJudgmentNoticeSource: 'cli' })
    expect(monitorOptions.at(-1).longJudgmentNoticeMs).toBe(0)
    await run({})
    expect('longJudgmentNoticeMs' in monitorOptions.at(-1)).toBe(false)
  })

  it('judgmentTimeoutMs reaches the SessionMonitor (resolved in the watch action); absent → core default (off)', async () => {
    monitorOptions.length = 0
    await run({ judgmentTimeoutMs: 120000, judgmentTimeoutSource: 'default' })
    expect(monitorOptions.at(-1).judgmentTimeoutMs).toBe(120000)
    await run({ judgmentTimeoutMs: 0 })
    expect(monitorOptions.at(-1).judgmentTimeoutMs).toBe(0)
    await run({})
    expect('judgmentTimeoutMs' in monitorOptions.at(-1)).toBe(false)
  })

  it('live state role: approve-only monitor → liveRole approve; primary monitor sets none (core default primary)', async () => {
    monitorOptions.length = 0
    await runMonitor(['a1'], ['a1'], 'mgr', { ...base, role: 'approve' }).catch((e) => { if (e !== ABORT) throw e })
    expect(monitorOptions.map((o) => o.liveRole)).toEqual(['approve'])
    monitorOptions.length = 0
    await run({})
    expect(monitorOptions.map((o) => o.liveRole)).toEqual([undefined])
    expect(approvePipelineLiveRole(true)).toBe('self-watch')
    expect(approvePipelineLiveRole(false)).toBe('approve')
    expect(approvePipelineLiveRole(undefined)).toBe('approve')
  })
})
