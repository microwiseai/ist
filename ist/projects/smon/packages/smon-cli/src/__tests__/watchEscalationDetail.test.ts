/**
 * --escalation-detail: precedence (CLI > config > default 'prompt') and wiring
 * (the Approver gets the mode; SessionMonitor gets a screenDetailFormatter that
 * produces the same reason+screen format for the 40s safety net).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const ABORT = new Error('__abort_after_monitor__')
const approverOptions: any[] = []
const monitorOptions: any[] = []

vi.mock('@ist/smon-responder', () => ({
  respond: vi.fn(),
  getKeymapFor: vi.fn(),
  createBasicMessengerDriver: vi.fn(() => ({})),
}))
vi.mock('@ist/smon-core', async (orig) => ({
  // Real pure helpers (normalizeSessionName, isPromptScreen, …); heavy classes stubbed.
  ...(await orig<typeof import('@ist/smon-core')>()),
  Notifier: class { constructor(_o: any) {} },
  SessionMonitor: class { constructor(_s: any, o: any) { monitorOptions.push(o); throw ABORT } },
}))
vi.mock('@ist/smon-approval', async (orig) => ({
  ...(await orig<typeof import('@ist/smon-approval')>()),
  AutoApproveRules: class { constructor(_p: any) {} },
  Approver: class { botStrategyName = 'none'; constructor(o: any) { approverOptions.push(o) } },
}))
vi.mock('@ist/sbot', () => ({ SessionStrategy: class {} }))
vi.mock('@ist/smon-debugger', () => ({ Collector: class {}, Logger: class {} }))
vi.mock('@ist/connection-config', () => ({ getDetectionServer: () => 'ws://local' }))
vi.mock('@ist/smon-audit', () => ({ createAuditLogger: () => ({ record: () => {} }) }))
vi.mock('../cli/config.js', () => ({
  loadSmonConfig: () => ({}),
  KNOWN_APPROVER_CLIS: ['claude', 'codex', 'cursor', 'gemini'],
}))
vi.mock('../cli/allow.js', () => ({ loadAllowPatterns: () => [] }))
// Retention must never run against the real ~/.ist/smon (also SMON_LOG_RETENTION_DAYS=0 in vitest env).
vi.mock('../cli/logRetention.js', () => ({ startRetention: vi.fn(() => ({ stop: () => {} })) }))
vi.mock('../state/index.js', () => ({
  SMON_CLI_VERSION: 'test', SMON_SAFETY_FEATURES: ['notify-only-marker', 'inbox-prompt-guard', 'session-name-normalization'], saveState: vi.fn(), cleanupState: vi.fn(), takeOwnLogFile: () => undefined, listRunningInstances: () => [], findInstancesBySession: () => [], findDuplicateWatchers: () => [], isExplicitlyWatchedElsewhere: () => false }))
vi.mock('../cli/patternProvider.js', () => ({
  registerProvidersForSessions: async () => ({ registered: [], fallback: [] }),
  getSessionCliType: () => undefined,
  extractCanonicalRequest: () => null,
  resolveApprovalKey: () => null,
  evaluateStallSignals: () => null,
}))

const { runMonitor, resolveEscalationDetail } = await import('../cli/watch.js')

const baseOptions = {
  strategy: 'gate-only',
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

describe('resolveEscalationDetail — CLI > config > default', () => {
  it('default is prompt', () => {
    expect(resolveEscalationDetail(undefined, undefined)).toEqual({ mode: 'prompt', source: 'default' })
  })
  it('config applies when no CLI flag', () => {
    expect(resolveEscalationDetail(undefined, 'tail:30')).toEqual({ mode: 'tail:30', source: 'config' })
  })
  it('CLI wins over config', () => {
    expect(resolveEscalationDetail('line', 'full')).toEqual({ mode: 'line', source: 'cli' })
  })
  it('invalid CLI value → error', () => {
    expect(resolveEscalationDetail('verbose', 'full').error).toMatch(/--escalation-detail must be one of/)
  })
  it('invalid config value → warning + default (never blocks the daemon)', () => {
    const r = resolveEscalationDetail(undefined, 'bogus')
    expect(r.mode).toBe('prompt')
    expect(r.warning).toMatch(/ignoring invalid config escalationDetail/)
  })
})

describe('runMonitor wiring', () => {
  beforeEach(() => {
    approverOptions.length = 0
    monitorOptions.length = 0
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  async function run(opts: Record<string, unknown>) {
    await expect(runMonitor(['w'], ['w'], 'mgr', { ...baseOptions, ...opts })).rejects.toBe(ABORT)
  }

  it('passes the resolved mode to the Approver (default prompt)', async () => {
    await run({})
    expect(approverOptions[0].escalationDetail).toBe('prompt')
  })

  it('passes tail:5 through, and the monitor formatter uses the same mode', async () => {
    await run({ escalationDetail: 'tail:5' })
    expect(approverOptions[0].escalationDetail).toBe('tail:5')
    const fmt = monitorOptions[0].screenDetailFormatter as (r: string, s: string) => string
    const screen = Array.from({ length: 9 }, (_, i) => `l${i}`).join('\n')
    expect(fmt('Waiting for 45s: x', screen)).toBe(
      'Waiting for 45s: x\n──────── screen: tail 5 ────────\nl4\nl5\nl6\nl7\nl8\n' + '─'.repeat(24)
    )
  })

  it("'line' → the safety-net formatter returns the reason line unchanged", async () => {
    await run({ escalationDetail: 'line' })
    expect(monitorOptions[0].screenDetailFormatter('Waiting for 45s', 'a\nb')).toBe('Waiting for 45s')
  })
})
