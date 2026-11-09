/**
 * Wiring test: runMonitor must construct SessionMonitor with notifyIdle enabled
 * by default, and disabled only when --no-notify-idle set commander's
 * options.notifyIdle to false. We capture the SessionMonitor options and abort
 * right after construction by throwing from its constructor.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const ABORT = new Error('__abort_after_monitor__')

const monitorOptions: any[] = []

vi.mock('@ist/smon-core', async (orig) => ({
  // Real pure helpers (normalizeSessionName, isPromptScreen, …); heavy classes stubbed.
  ...(await orig<typeof import('@ist/smon-core')>()),
  Notifier: class { constructor(_o: any) {} },
  SessionMonitor: class {
    constructor(_s: any, o: any) {
      monitorOptions.push(o)
      throw ABORT
    }
  },
}))

vi.mock('@ist/smon-responder', () => ({
  respond: vi.fn(async () => ({ ok: true, ops: [] })),
  getKeymapFor: vi.fn(() => ({ id: 'k' })),
  createBasicMessengerDriver: vi.fn(() => ({ id: 'd' })),
}))
vi.mock('@ist/smon-approval', async (orig) => ({
  // Real, pure escalation-detail helpers (parse/format); heavy classes stubbed.
  ...(await orig<typeof import('@ist/smon-approval')>()),
  AutoApproveRules: class { constructor(_p: any) {} },
  Approver: class { botStrategyName = 'none'; constructor(_o: any) {} },
}))
vi.mock('@ist/sbot', () => ({ SessionStrategy: class {} }))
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
  saveState: vi.fn(),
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

const { runMonitor } = await import('../cli/watch.js')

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

describe('runMonitor wiring — notifyIdle', () => {
  beforeEach(() => {
    monitorOptions.length = 0
    vi.clearAllMocks()
  })

  it('enables notifyIdle by default (option absent)', async () => {
    await expect(runMonitor(['w'], ['w'], 'mgr', { ...baseOptions })).rejects.toBe(ABORT)
    expect(monitorOptions).toHaveLength(1)
    expect(monitorOptions[0].notifyIdle).toBe(true)
  })

  it('enables notifyIdle when commander leaves it true', async () => {
    await expect(
      runMonitor(['w'], ['w'], 'mgr', { ...baseOptions, notifyIdle: true })
    ).rejects.toBe(ABORT)
    expect(monitorOptions[0].notifyIdle).toBe(true)
  })

  it('disables notifyIdle when --no-notify-idle set it to false', async () => {
    await expect(
      runMonitor(['w'], ['w'], 'mgr', { ...baseOptions, notifyIdle: false })
    ).rejects.toBe(ABORT)
    expect(monitorOptions[0].notifyIdle).toBe(false)
  })
})
