/**
 * Wiring test: runMonitor passes promptCapture to SessionMonitor (as the
 * episode-hook capturer; the resolved options are its `captureOptions`).
 * Precedence: --no-prompt-capture (options.promptCapture=false) > config
 * promptCapture.enabled > default on. Aborts right after construction.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const ABORT = new Error('__abort_after_monitor__')

const monitorOptions: any[] = []

vi.mock('@ist/smon-core', async (orig) => ({
  // Real pure helpers (normalizeSessionName, isPromptScreen, …); heavy classes stubbed.
  ...(await orig<typeof import('@ist/smon-core')>()),
  PromptCapturer: class {},
  PromptCollector: class {},
  readPromptRecords: () => [],
  aggregatePromptStats: () => ({}),
  defaultPromptCaptureDir: () => '/x',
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
  // Real pure helpers (escalation-detail formatters, notify-only policy, …).
  ...(await orig<typeof import('@ist/smon-approval')>()),
  AutoApproveRules: class { constructor(_p: any) {} },
  Approver: class { botStrategyName = 'none'; constructor(_o: any) {} },
}))
vi.mock('@ist/sbot', () => ({ SessionStrategy: class {} }))
vi.mock('@ist/smon-debugger', () => ({ Collector: class {}, Logger: class {} }))
vi.mock('@ist/connection-config', () => ({ getDetectionServer: () => 'ws://local' }))
let smonConfig: any = {}
vi.mock('../cli/config.js', () => ({
  loadSmonConfig: () => smonConfig,
  KNOWN_APPROVER_CLIS: ['claude', 'codex', 'cursor', 'gemini'],
}))
vi.mock('../cli/allow.js', () => ({ loadAllowPatterns: () => [] }))
// Retention must never run against the real ~/.ist/smon (also SMON_LOG_RETENTION_DAYS=0 in vitest env).
vi.mock('../cli/logRetention.js', () => ({ startRetention: vi.fn(() => ({ stop: () => {} })) }))
vi.mock('../state/index.js', () => ({
  SMON_CLI_VERSION: 'test',
  SMON_SAFETY_FEATURES: ['notify-only-marker', 'inbox-prompt-guard', 'session-name-normalization'],
  saveState: vi.fn(),
  cleanupState: vi.fn(), takeOwnLogFile: () => undefined, listRunningInstances: () => [],
  findInstancesBySession: () => [], findDuplicateWatchers: () => [], isExplicitlyWatchedElsewhere: () => false,
}))
vi.mock('../cli/patternProvider.js', () => ({
  registerProvidersForSessions: async () => ({ registered: [], fallback: [] }),
  getSessionCliType: () => 'codex',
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

describe('runMonitor wiring — promptCapture', () => {
  beforeEach(() => {
    monitorOptions.length = 0
    smonConfig = {}
    delete process.env.SMON_PROMPTS_DIR
    vi.clearAllMocks()
  })

  it('on by default: capture options with manager + enrich', async () => {
    await expect(runMonitor(['w'], ['w'], 'mgr', { ...baseOptions })).rejects.toBe(ABORT)
    const pc = monitorOptions[0].promptCapture.captureOptions
    expect(pc).toBeTruthy()
    expect(pc.manager).toBe('mgr')
    expect(pc.dir).toBeUndefined()
    expect(pc.source).toBe('watch')
    expect(typeof pc.enrich).toBe('function')
  })

  it('--prompt-capture → on even when config disables it', async () => {
    smonConfig = { promptCapture: { enabled: false } }
    await expect(runMonitor(['w'], ['w'], 'mgr', { ...baseOptions, promptCapture: true })).rejects.toBe(ABORT)
    expect(monitorOptions[0].promptCapture.captureOptions).toBeTruthy()
  })

  it('--no-prompt-capture → off (beats config true)', async () => {
    smonConfig = { promptCapture: { enabled: true } }
    await expect(runMonitor(['w'], ['w'], 'mgr', { ...baseOptions, promptCapture: false })).rejects.toBe(ABORT)
    expect(monitorOptions[0].promptCapture.captureOptions).toBe(false)
  })

  it('config promptCapture.enabled=false → off (no CLI flag)', async () => {
    smonConfig = { promptCapture: { enabled: false } }
    await expect(runMonitor(['w'], ['w'], 'mgr', { ...baseOptions })).rejects.toBe(ABORT)
    expect(monitorOptions[0].promptCapture.captureOptions).toBe(false)
  })

  it('SMON_PROMPTS_DIR overrides the storage dir', async () => {
    process.env.SMON_PROMPTS_DIR = '/tmp/x-prompts'
    await expect(runMonitor(['w'], ['w'], 'mgr', { ...baseOptions })).rejects.toBe(ABORT)
    expect(monitorOptions[0].promptCapture.captureOptions.dir).toBe('/tmp/x-prompts')
    delete process.env.SMON_PROMPTS_DIR
  })
})

describe('runMonitor wiring — promptCapture rawTail', () => {
  it('config promptCapture.rawTail=true is forwarded (default false)', async () => {
    monitorOptions.length = 0
    smonConfig = {}
    await expect(runMonitor(['w'], ['w'], 'mgr', { ...baseOptions })).rejects.toBe(ABORT)
    expect(monitorOptions[0].promptCapture.captureOptions.rawTail).toBe(false)
    smonConfig = { promptCapture: { rawTail: true } }
    await expect(runMonitor(['w'], ['w'], 'mgr', { ...baseOptions })).rejects.toBe(ABORT)
    expect(monitorOptions[1].promptCapture.captureOptions.rawTail).toBe(true)
  })
})
