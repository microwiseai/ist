/**
 * ERROR-BEHAVIOR LOCK (tmux-dip gate 5) — LoggableSession tmux call sites.
 *
 * Implementation-agnostic: the child_process mock fails a tmux command whether it arrives as a
 * shell STRING (legacy exec) or as an ARGV (terminal-backend execFile), so the same assertions run
 * against the pre-migration code and the migrated code. A failing tmux call (no session / no
 * server / command error all surface as a non-zero exit → rejected exec) must produce the same
 * outcome as before:
 *   set-option (mouse/history-limit)      → start() REJECTS
 *   set-environment CHOOK_* / PATH        → swallowed (warn), remaining chook keys skipped,
 *                                            IST_CLI_TYPE still applied, start() RESOLVES
 *   set-environment IST_CLI_TYPE          → start() REJECTS
 *   rename-session                        → rename() REJECTS before the registry/log dir change
 * No legacy call site had a timeout (plain exec), so no timeout semantics to preserve.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { ISessionRegistry } from './registry/ISessionRegistry'

const h = vi.hoisted(() => {
  const calls: string[] = []
  let failOn: RegExp | null = null
  return {
    calls,
    get failOn() { return failOn },
    setFail: (re: RegExp | null) => { failOn = re },
    reset: () => { calls.length = 0; failOn = null },
  }
})

vi.mock('child_process', () => {
  const custom = Symbol.for('nodejs.util.promisify.custom')
  const run = (line: string) => {
    h.calls.push(line)
    if (h.failOn && h.failOn.test(line)) {
      const err: any = new Error(`Command failed: ${line}\nno such session`)
      err.code = 1
      return Promise.reject(err)
    }
    return Promise.resolve({ stdout: '', stderr: '' })
  }
  const exec: any = (cmd: string, ...rest: any[]) => {
    const cb = rest[rest.length - 1]
    run(cmd).then(() => cb?.(null, '', ''), (e) => cb?.(e, '', ''))
  }
  exec[custom] = (cmd: string) => run(cmd)
  const execFile: any = (file: string, args: string[], ...rest: any[]) => {
    const cb = rest[rest.length - 1]
    run([file, ...args].join(' ')).then(() => cb?.(null, '', ''), (e) => cb?.(e, '', ''))
  }
  execFile[custom] = (file: string, args: string[]) => run([file, ...args].join(' '))
  return {
    exec,
    execFile,
    execSync: vi.fn(() => Buffer.from('/usr/bin/x')),
    spawn: vi.fn(() => ({ pid: 999, unref: vi.fn(), once: vi.fn(), removeListener: vi.fn() })),
  }
})

const tmuxSessionExistsMock = vi.fn()
vi.mock('./utils', () => ({
  createTimestamp: vi.fn(() => '20260716_120000'),
  getISOTimestamp: vi.fn(() => '2026-07-16T12:00:00Z'),
  tmuxSessionExists: (name: string) => tmuxSessionExistsMock(name),
}))

// tmux-dip :178: the CLI preflight is an in-process PATH lookup; the CLI is always present here
// (the previous execSync('which <cli>') mock always succeeded).
vi.mock('./find-executable', () => ({ findExecutable: (name: string) => `/usr/bin/${name}` }))

// fs: stub the handful of calls the lifecycle path makes.
vi.mock('fs', () => ({
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  existsSync: vi.fn(() => true),
  renameSync: vi.fn(),
  rmSync: vi.fn(),
}))

// terminal-display: no-op (it issues its own tmux calls we don't want here).
vi.mock('@ist/terminal-display', () => ({
  applySessionDisplay: vi.fn(),
  getProcessTitle: vi.fn((name: string, cliType = 'claude') => `<${cliType}>${name}`),
}))

// config + processor factory: avoid spawning a real background processor.
vi.mock('./config', () => ({ getProcessorType: vi.fn(() => 'pipe-pane') }))
vi.mock('./processors/ProcessorFactory', () => ({
  ProcessorFactory: { create: vi.fn(() => ({ start: vi.fn(() => 12345), stop: vi.fn() })) },
}))

// hooks: neutralize onStart/onStop.
vi.mock('@ist/logsession-hooks', () => ({
  runOnStart: vi.fn(),
  runOnStop: vi.fn(),
  hasHooksConfig: () => false,
}))

// adapter: minimal fake so buildArgs + preflight `which <command>` work.
// T-b2: start() now calls buildArgs() (clean argv), not buildCommand() (bash string).
vi.mock('./adapter-shim', () => {
  const fakeAdapter = {
    command: 'claude',
    buildArgs: () => ['claude', '--resume', 'xyz'],
  }
  return {
    AdapterRegistry: {
      // tryGet: soft path (preflight). get: error-centralization path
      // (buildArgv/start sessionId) — mirrors adapters-core 0.4.2 get() which
      // returns the adapter or throws a rich error when unregistered.
      tryGet: vi.fn(() => fakeAdapter),
      get: vi.fn(() => fakeAdapter),
    },
  }
})

import * as fs from 'fs'
import { LoggableSession } from './LoggableSession'

function mockRegistry(overrides: Partial<ISessionRegistry> = {}): ISessionRegistry {
  return {
    getAppDir: vi.fn(() => '/tmp/ist-test'),
    getLogsDir: vi.fn(() => '/tmp/ist-test/logs'),
    getSessionsDir: vi.fn(() => '/tmp/ist-test/sessions'),
    getConfigPath: vi.fn(() => '/tmp/ist-test/config.json'),
    getTmuxPrefix: vi.fn(() => 'ist'),
    initAppDir: vi.fn(),
    loadConfig: vi.fn(() => ({})),
    saveConfig: vi.fn(),
    loadMetadata: vi.fn(() => null),
    saveMetadata: vi.fn(),
    loadActiveSession: vi.fn(() => null),
    saveActiveSession: vi.fn(),
    removeActiveSession: vi.fn(),
    getProfilesDir: vi.fn(() => '/tmp/ist-test/profiles'),
    loadProfile: vi.fn(() => null),
    saveProfile: vi.fn(),
    listProfiles: vi.fn(() => []),
    deleteProfile: vi.fn(),
    ...overrides,
  } as unknown as ISessionRegistry
}


let origHome: string | undefined
let origPath: string | undefined
beforeEach(() => {
  h.reset()
  vi.clearAllMocks()
  ;(LoggableSession as any).lastStartAttempt?.clear?.()
  tmuxSessionExistsMock.mockResolvedValue(false)
  origHome = process.env.HOME
  origPath = process.env.PATH
  process.env.HOME = '/home/tuser'
  process.env.PATH = '/usr/bin:/bin'
})
afterEach(() => {
  process.env.HOME = origHome
  process.env.PATH = origPath
})

const start = () =>
  new LoggableSession('demo', mockRegistry()).start({ detach: true, cliType: 'claude', claudeSessionId: 'sid-1' })
const tmuxCalls = () => h.calls.filter((c) => c.startsWith('tmux '))

describe('LoggableSession.start — tmux failure semantics (gate 5)', () => {
  it('set-option mouse fails → start() rejects', async () => {
    h.setFail(/^tmux set-option .*mouse/)
    await expect(start()).rejects.toThrow()
  })

  it('set-option history-limit fails → start() rejects', async () => {
    h.setFail(/^tmux set-option .*history-limit/)
    await expect(start()).rejects.toThrow()
  })

  it('set-environment CHOOK_HOME fails → swallowed; CHOOK_SESSION/PATH skipped; IST_CLI_TYPE applied; start() resolves', async () => {
    h.setFail(/^tmux set-environment .*CHOOK_HOME/)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(start()).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Failed to setup chook environment'))
    const calls = tmuxCalls()
    expect(calls.some((c) => c.includes('CHOOK_SESSION'))).toBe(false)
    expect(calls.some((c) => / PATH /.test(c))).toBe(false)
    expect(calls.some((c) => c.includes('IST_CLI_TYPE'))).toBe(true)
    warn.mockRestore()
  })

  it('set-environment PATH fails → swallowed; start() resolves', async () => {
    h.setFail(/^tmux set-environment .* PATH /)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(start()).resolves.toBeUndefined()
    expect(tmuxCalls().some((c) => c.includes('IST_CLI_TYPE'))).toBe(true)
    warn.mockRestore()
  })

  it('set-environment IST_CLI_TYPE fails → start() rejects', async () => {
    h.setFail(/^tmux set-environment .*IST_CLI_TYPE/)
    await expect(start()).rejects.toThrow()
  })
})

describe('LoggableSession.rename — tmux failure semantics (gate 5)', () => {
  it('rename-session fails → rename() rejects; registry and log dir untouched', async () => {
    tmuxSessionExistsMock.mockResolvedValue(true)
    vi.mocked(fs.existsSync).mockImplementation((p: any) => String(p).endsWith('/old'))
    const reg = mockRegistry({
      loadActiveSession: vi.fn((n: string) =>
        n === 'old' ? ({ tmux_session: 'ist-old', log_dir: '/tmp/ist-test/logs/old', started_at: 'x' } as any) : null,
      ),
    })
    h.setFail(/^tmux rename-session /)
    await expect(LoggableSession.rename('old', 'new', reg)).rejects.toThrow()
    expect(reg.saveActiveSession).not.toHaveBeenCalled()
    expect(reg.removeActiveSession).not.toHaveBeenCalled()
    expect(fs.renameSync).not.toHaveBeenCalled()
  })
})
