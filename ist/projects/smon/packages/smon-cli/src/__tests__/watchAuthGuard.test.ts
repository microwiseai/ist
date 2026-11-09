/**
 * Wiring: `smon watch` token preflight + AuthGuard.
 *   - expired token → exit 1 BEFORE detector-agent auto-start / daemon spawn
 *   - --allow-expired-token → starts, and the flag is forwarded to the daemon child
 *   - runMonitor enables the SessionMonitor authGuard
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Command } from 'commander'

const ABORT = new Error('__abort_after_monitor__')
const EXIT = (code: number) => new Error(`__exit_${code}__`)
const monitorOptions: any[] = []

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: 'HS256' })}.${b64(claims)}.SIG_SECRET_W`
let currentToken: string | undefined

const spawnMock = vi.fn(() => ({ pid: 999, unref() {} }))
const spawnSyncMock = vi.fn(() => ({ status: 0 }))
vi.mock('child_process', async (orig) => ({
  ...(await orig<typeof import('child_process')>()),
  spawn: spawnMock,
  spawnSync: spawnSyncMock,
}))
vi.mock('fs', async (orig) => {
  const real = await orig<typeof import('fs')>()
  return {
    ...real,
    // detector-agent PID file → "running" (this process), so no auto-start happens
    existsSync: (p: any) => (String(p).endsWith('detection-agent.pid') ? true : real.existsSync(p)),
    readFileSync: (p: any, ...a: any[]) =>
      String(p).endsWith('detection-agent.pid') ? String(process.pid) : (real.readFileSync as any)(p, ...a),
    mkdirSync: vi.fn(),
    openSync: vi.fn(() => 99),
  }
})

vi.mock('@ist/smon-core', async (orig) => ({
  ...(await orig<typeof import('@ist/smon-core')>()),
  Notifier: class { constructor(_o: any) {} },
  readSessionRegistry: () => [],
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
  ...(await orig<typeof import('@ist/smon-approval')>()),
  AutoApproveRules: class { constructor(_p: any) {} },
  Approver: class { botStrategyName = 'none'; constructor(_o: any) {} },
}))
vi.mock('@ist/sbot', () => ({ SessionStrategy: class {} }))
vi.mock('@ist/smon-debugger', () => ({ Collector: class {}, Logger: class {} }))
vi.mock('@ist/connection-config', () => ({
  getDetectionServer: () => 'ws://local',
  getToken: () => currentToken,
}))
vi.mock('../cli/config.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('../cli/config.js')),
  loadSmonConfig: () => ({}),
  KNOWN_APPROVER_CLIS: ['claude', 'codex', 'cursor', 'gemini'],
}))
vi.mock('../cli/allow.js', () => ({ loadAllowPatterns: () => [] }))
// Retention must never run against the real ~/.ist/smon (also SMON_LOG_RETENTION_DAYS=0 in vitest env).
vi.mock('../cli/logRetention.js', () => ({ startRetention: vi.fn(() => ({ stop: () => {} })) }))
vi.mock('../state/index.js', () => ({
  SMON_CLI_VERSION: 'test', SMON_SAFETY_FEATURES: ['notify-only-marker'],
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

const { runMonitor, registerWatchCommand } = await import('../cli/watch.js')
// Registration check: 'w' and 'mgr' are running (no real tmux in tests).
const { tmuxIo } = await import('../cli/watchSet.js')
tmuxIo.list = async () => ['ist--w', 'ist--mgr']
tmuxIo.has = () => true

const baseOptions = {
  strategy: 'gate-only', timeout: '40000', circuitThreshold: '3', circuitWindow: '30000',
  circuitCooldown: '300000', requireVisibleMenu: true, interval: '1500', profile: 'sbot',
  server: 'ws://local', stallThreshold: '0', dryRun: false, verbose: false,
}

async function runWatch(args: string[]) {
  const program = new Command()
  program.exitOverride()
  registerWatchCommand(program)
  const errs: string[] = []
  const logs: string[] = []
  const errSpy = vi.spyOn(console, 'error').mockImplementation((...a: any[]) => { errs.push(a.join(' ')) })
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: any[]) => { logs.push(a.join(' ')) })
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((c: number) => { throw EXIT(c) }) as any)
  let thrown: unknown
  try {
    await program.parseAsync(['node', 'smon', 'watch', ...args])
  } catch (e) {
    thrown = e
  } finally {
    errSpy.mockRestore(); logSpy.mockRestore(); exitSpy.mockRestore()
  }
  return { thrown, errs, logs }
}

describe('smon watch token preflight', () => {
  beforeEach(() => {
    monitorOptions.length = 0
    vi.clearAllMocks()
  })

  it('expired token → exit 1 with guidance, before agent auto-start / daemon spawn', async () => {
    currentToken = jwt({ iat: 1, exp: Math.floor(Date.now() / 1000) - 60 })
    const r = await runWatch(['w', '-n', 'mgr', '-d'])
    expect((r.thrown as Error)?.message).toBe('__exit_1__')
    expect(r.errs.join('\n')).toMatch(/token expired.*detector-agent login/s)
    expect(spawnSyncMock).not.toHaveBeenCalled()
    expect(spawnMock).not.toHaveBeenCalled()
    expect([...r.errs, ...r.logs].join('\n')).not.toContain('SIG_SECRET_W')
  })

  it('--allow-expired-token → starts; the flag is forwarded to the daemon child', async () => {
    currentToken = jwt({ exp: Math.floor(Date.now() / 1000) - 60 })
    const r = await runWatch(['w', '-n', 'mgr', '-d', '--allow-expired-token'])
    expect((r.thrown as Error)?.message).toBe('__exit_0__') // spawnDaemon exits 0
    expect(spawnMock).toHaveBeenCalledTimes(1)
    const childArgs = (spawnMock.mock.calls[0] as any)[1] as string[]
    expect(childArgs).toContain('--allow-expired-token')
    expect(r.errs.join('\n')).toMatch(/EXPIRED.*--allow-expired-token/s)
  })

  it('valid token → daemon spawned without the override flag', async () => {
    currentToken = jwt({ exp: Math.floor(Date.now() / 1000) + 20 * 86400 })
    const r = await runWatch(['w', '-n', 'mgr', '-d'])
    expect((r.thrown as Error)?.message).toBe('__exit_0__')
    const childArgs = (spawnMock.mock.calls[0] as any)[1] as string[]
    expect(childArgs).not.toContain('--allow-expired-token')
    expect(r.logs.join('\n')).toMatch(/Token: +valid/)
  })
})

describe('runMonitor wiring — authGuard', () => {
  beforeEach(() => { monitorOptions.length = 0 })

  it('enables the SessionMonitor auth guard', async () => {
    await expect(runMonitor(['w'], ['w'], 'mgr', { ...baseOptions })).rejects.toBe(ABORT)
    expect(monitorOptions).toHaveLength(1)
    expect(monitorOptions[0].authGuard).toEqual({})
  })
})
