/**
 * REQUIRED COMMAND-STRING LOCK — LoggableSession.start() create path.
 *
 * WHY THIS IS A MOCK (and NOT converted to real tmux — 실물 우선 exception):
 * start() cannot run hermetically. It requires a real CLI adapter BINARY (claude/codex/…)
 * resolvable on PATH, builds+writes a /tmp exec script, spawns a DETACHED background
 * streamer (pipe-pane/optimized processor), and attaches. None of that is reproducible in
 * CI. So the emitted tmux create commands are pinned here as the SOLE safety net for the
 * M3 backend swap. This is NOT mock-theater: it asserts only the exact command STRINGS the
 * real subject emits (real LoggableSession, real command generation) — no faked success of
 * a mocked subject. The cleanly convertible lifecycle (stop/kill, has-session) was moved to
 * the real-tmux pass-through spy in LoggableSession.real-tmux.test.ts; only the
 * real-impossible create path remains locked here.
 *
 * Locks: start(detach) → new-session -d -s, set-option (mouse/history-limit),
 *        set-environment (CHOOK_HOME/CHOOK_SESSION/[CHOOK_HOOKS]/PATH/IST_CLI_TYPE).
 *
 * child_process is spied (exec via util.promisify custom symbol; execSync for `which`).
 * Registry/display/processor/hooks are stubbed so ONLY the tmux command strings run.
 * The /tmp command-script path carries a Date.now() stamp → pinned with a tight regex.
 *
 * ⚠️ DO NOT relax an assertion to make a refactor pass.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { ISessionRegistry } from './registry/ISessionRegistry'

// ---- child_process spy: capture the exact tmux argv ----
// tmux-dip executor change (run → runArgv): terminal-backend 0.4 runs tmux via execFile (argv,
// no shell). The spy records [file, ...args]; expectations keep the LEGACY command strings
// verbatim and convert them with a real bash (legacyArgv) → byte-identity of what tmux receives.
const h = vi.hoisted(() => {
  const calls: string[][] = []
  const probes: string[][] = []
  return { calls, probes, reset: () => { calls.length = 0; probes.length = 0 } }
})

vi.mock('child_process', () => {
  const custom = Symbol.for('nodejs.util.promisify.custom')
  // Only tmux invocations are recorded (the backend's isAvailable() probe `which tmux` also goes
  // through execFile since tmux-dip (a); it is locked separately below via h.probes).
  const execFile: any = (file: string, args: string[], ...rest: any[]) => {
    ;(file === 'tmux' ? h.calls : h.probes).push([file, ...args])
    const cb = rest[rest.length - 1]
    if (typeof cb === 'function') cb(null, '', '')
  }
  execFile[custom] = (file: string, args: string[]) => {
    ;(file === 'tmux' ? h.calls : h.probes).push([file, ...args])
    return Promise.resolve({ stdout: '', stderr: '' })
  }
  return {
    execFile,
    // preflight `which tmux` / `which claude` must succeed (no throw).
    execSync: vi.fn(() => Buffer.from('/usr/bin/x')),
    spawn: vi.fn(() => ({ pid: 999, unref: vi.fn(), once: vi.fn(), removeListener: vi.fn() })),
  }
})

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

// utils: fixed timestamps; tmuxSessionExists is controlled per-test.
const tmuxSessionExistsMock = vi.fn()
vi.mock('./utils', () => ({
  createTimestamp: vi.fn(() => '20260716_120000'),
  getISOTimestamp: vi.fn(() => '2026-07-16T12:00:00Z'),
  tmuxSessionExists: (name: string) => tmuxSessionExistsMock(name),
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
const fakeAdapter: Record<string, unknown> = vi.hoisted(() => ({
  command: 'claude',
  buildArgs: () => ['claude', '--resume', 'xyz'],
}))
vi.mock('./adapter-shim', () => {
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

import { LoggableSession } from './LoggableSession'
import { legacyArgv } from './test-support/legacy-argv'

const realCp = await vi.importActual<typeof import('child_process')>('child_process')
const L = (cmd: string) => legacyArgv(realCp.execFileSync, cmd)
import { applySessionDisplay } from '@ist/terminal-display'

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
  // Deterministic env so CHOOK_HOME / PATH commands are byte-exact.
  origHome = process.env.HOME
  origPath = process.env.PATH
  process.env.HOME = '/home/tuser'
  process.env.PATH = '/usr/bin:/bin'
})

afterEach(() => {
  process.env.HOME = origHome
  process.env.PATH = origPath
})

// T-b2 INTENDED BYTE CHANGE (owner-approved; NOT a relaxation):
// new-session no longer runs a /tmp exec-script built from buildCommand's bash string. It now
// runs the CLEAN argv from buildArgs(), double-shell-escaped by shell-escape.tmuxCommandArg
// (each element single-quoted for the tmux pane shell, whole wrapped for the outer sh -c). This
// REMOVES the adapter shell-injection hole and fixes spaces/`$`/quotes robustness — the command
// STRING is still fully pinned below (byte-exact), just to the safe form. argv = [claude,--resume,xyz].
//
// C2 INTENDED BYTE CHANGE: the session cwd is ALWAYS passed to the backend (`-c <cwd>`), default
// process.cwd(). The path is single-quoted by loggable → exactly one tmux argument (spaces safe).
const ARGV_TAIL = `''\\''claude'\\'' '\\''--resume'\\'' '\\''xyz'\\'''`
const NEW_SESSION_CMD = `tmux new-session -d -s ist-demo -c '/work/my dir' ${ARGV_TAIL}`

describe('LoggableSession.start(detach) — create path golden', () => {
  it('emits new-session, set-option x2, chook/cli set-environment in exact order', async () => {
    const session = new LoggableSession('demo', mockRegistry())
    await session.start({ detach: true, cliType: 'claude', claudeSessionId: 'sid-1', cwd: '/work/my dir' })

    expect(h.calls[0]).toEqual(L(NEW_SESSION_CMD))
    expect(h.calls.slice(1)).toEqual([
      'tmux set-option -t ist-demo mouse on',
      'tmux set-option -t ist-demo history-limit 50000',
      'tmux set-environment -t ist-demo CHOOK_HOME "/home/tuser/.chook"',
      'tmux set-environment -t ist-demo CHOOK_SESSION "demo"',
      'tmux set-environment -t ist-demo PATH "/home/tuser/.chook/bin:/usr/bin:/bin"',
      'tmux set-environment -t ist-demo IST_CLI_TYPE "claude"',
    ].map(L))
    expect(h.calls).toHaveLength(7)
  })

  it('C2: without a cwd option, new-session gets -c process.cwd()', async () => {
    const session = new LoggableSession('demo', mockRegistry())
    await session.start({ detach: true, cliType: 'claude', cliSessionId: 'sid-1' })
    expect(h.calls[0]).toEqual(['tmux', 'new-session', '-d', '-s', 'ist-demo', '-c', process.cwd(), ...L(`x ${ARGV_TAIL}`).slice(1)])
  })

  it('C4: invalid cols/rows rejects before any tmux command', async () => {
    const session = new LoggableSession('demo', mockRegistry())
    await expect(session.start({ detach: true, cliType: 'claude', cols: 0 })).rejects.toThrow(/Invalid cols/)
    expect(h.calls).toHaveLength(0)
  })

  it('tmux preflight is the backend probe with the legacy argv (`which tmux`)', async () => {
    const session = new LoggableSession('demo', mockRegistry())
    await session.start({ detach: true, cliType: 'claude', claudeSessionId: 'sid-1' })
    expect(h.probes).toEqual([L('which tmux')])
  })

  it('inserts CHOOK_HOOKS set-environment when the profile declares hooks', async () => {
    const session = new LoggableSession('demo', mockRegistry())
    await session.start({
      detach: true,
      cliType: 'claude',
      claudeSessionId: 'sid-1',
      profile: { name: 'p1', hooks: ['h1', 'h2'] } as any,
    })

    const idx = (cmd: string) => h.calls.findIndex((c) => JSON.stringify(c) === JSON.stringify(L(cmd)))
    expect(idx('tmux set-environment -t ist-demo CHOOK_HOOKS "h1,h2"')).toBeGreaterThanOrEqual(0)
    // CHOOK_HOOKS sits between CHOOK_SESSION and PATH.
    const iSession = idx('tmux set-environment -t ist-demo CHOOK_SESSION "demo"')
    const iHooks = idx('tmux set-environment -t ist-demo CHOOK_HOOKS "h1,h2"')
    const iPath = idx('tmux set-environment -t ist-demo PATH "/home/tuser/.chook/bin:/usr/bin:/bin"')
    expect(iSession).toBeLessThan(iHooks)
    expect(iHooks).toBeLessThan(iPath)
  })
})

describe('LoggableSession.start(detach) — status bar identity (profile · sessionRole)', () => {
  it('passes profile name and the profile sessionRole verbatim to applySessionDisplay', async () => {
    const session = new LoggableSession('demo', mockRegistry())
    await session.start({
      detach: true,
      cliType: 'claude',
      claudeSessionId: 'sid-1',
      profile: { name: 'demo-worker', sessionRole: 'worker' },
    })

    expect(applySessionDisplay).toHaveBeenCalledTimes(1)
    expect(applySessionDisplay).toHaveBeenCalledWith(
      expect.objectContaining({ sessionName: 'demo', profile: 'demo-worker', role: 'worker' })
    )
  })

  it('profile without sessionRole -> role undefined (omitted downstream, never derived)', async () => {
    const session = new LoggableSession('demo', mockRegistry())
    await session.start({
      detach: true,
      cliType: 'claude',
      claudeSessionId: 'sid-1',
      profile: { name: 'plain' },
    })

    const opts = vi.mocked(applySessionDisplay).mock.calls[0][0]
    expect(opts.profile).toBe('plain')
    expect(opts.role).toBeUndefined()
  })

  it('no profile -> both profile and role undefined', async () => {
    const session = new LoggableSession('demo', mockRegistry())
    await session.start({ detach: true, cliType: 'claude', claudeSessionId: 'sid-1' })

    const opts = vi.mocked(applySessionDisplay).mock.calls[0][0]
    expect(opts.profile).toBeUndefined()
    expect(opts.role).toBeUndefined()
  })
})

// NOTE: stop() (kill-session) and rename() (rename-session) were REMOVED from this lock —
// they are cleanly real-testable and now live in LoggableSession.real-tmux.test.ts as a
// real-tmux pass-through spy (real behavior + byte-identity). Only the real-impossible
// create path (start) remains locked above.

describe('LoggableSession.start — metadata cli_session_id (CLI-neutral, legacy alias kept)', () => {
  it('writes cli_session_id and claude_session_id (session + log file); cliSessionId option wins', async () => {
    const reg = mockRegistry()
    const session = new LoggableSession('demo', reg)
    await session.start({ detach: true, cliType: 'claude', cliSessionId: 'sid-new', claudeSessionId: 'sid-old' })
    const md = vi.mocked(reg.saveMetadata).mock.calls[0][1]
    expect(md.cli_session_id).toBe('sid-new')
    expect(md.claude_session_id).toBe('sid-new')
    expect(md.log_files[0]).toMatchObject({ cli_session_id: 'sid-new', claude_session_id: 'sid-new' })
  })
})

// ---- C8: adapter launch files (ensureLaunchFiles / releaseTempFiles) — backport of main ebaaf54 ----
describe('LoggableSession — adapter launch files (C8)', () => {
  const events: string[] = []
  const CWD = '/work/my dir'
  const isNewSession = (c: string[]) => c[0] === 'tmux' && c[1] === 'new-session'
  afterEach(() => {
    delete fakeAdapter.ensureLaunchFiles
    delete fakeAdapter.releaseTempFiles
    fakeAdapter.buildArgs = () => ['claude', '--resume', 'xyz']
    events.length = 0
  })

  it('old adapter (no hooks): start emits exactly the same tmux calls as before', async () => {
    await new LoggableSession('demo', mockRegistry()).start({ detach: true, cliType: 'claude', claudeSessionId: 'sid-1', cwd: CWD })
    expect(h.calls[0]).toEqual(L(NEW_SESSION_CMD))
    expect(h.calls).toHaveLength(7)
  })

  it('ensureLaunchFiles(id) runs after buildArgs and before createSession; no release after spawn', async () => {
    fakeAdapter.buildArgs = (o: { sessionId: string }) => {
      events.push(`buildArgs:${o.sessionId}`)
      return ['claude', '--resume', 'xyz']
    }
    fakeAdapter.ensureLaunchFiles = async (id: string) => {
      events.push(`ensure:${id}:newSessionsSoFar=${h.calls.filter(isNewSession).length}`)
    }
    fakeAdapter.releaseTempFiles = (id: string) => {
      events.push(`release:${id}`)
    }
    const reg = mockRegistry()
    await new LoggableSession('demo', reg).start({ detach: true, cliType: 'claude', claudeSessionId: 'sid-1', cwd: CWD })
    expect(events).toEqual(['buildArgs:sid-1', 'ensure:sid-1:newSessionsSoFar=0'])
    expect(h.calls.filter(isNewSession)).toHaveLength(1)
    // the key is saved for the release after the session ends
    expect(vi.mocked(reg.saveActiveSession).mock.calls[0][1]).toMatchObject({ launch_session_id: 'sid-1' })
  })

  it('accepts a SYNC ensureLaunchFiles too', async () => {
    fakeAdapter.ensureLaunchFiles = (id: string) => {
      events.push(`ensure:${id}`)
    }
    await new LoggableSession('demo', mockRegistry()).start({ detach: true, cliType: 'claude', claudeSessionId: 'sid-2' })
    expect(events).toEqual(['ensure:sid-2'])
  })

  it('ensureLaunchFiles failure → launch fails, releaseTempFiles(id) runs, no session is created', async () => {
    fakeAdapter.ensureLaunchFiles = async () => {
      throw new Error('disk full')
    }
    fakeAdapter.releaseTempFiles = async (id: string) => {
      events.push(`release:${id}`)
    }
    const reg = mockRegistry()
    await expect(
      new LoggableSession('demo', reg).start({ detach: true, cliType: 'claude', claudeSessionId: 'sid-3' }),
    ).rejects.toThrow(/Launch failed: the adapter could not prepare its launch files \(disk full\)/)
    expect(events).toEqual(['release:sid-3'])
    expect(h.calls.filter(isNewSession)).toEqual([])
    expect(reg.saveActiveSession).not.toHaveBeenCalled()
  })

  it('createSession failure after ensure → releaseTempFiles(id) runs and the launch rejects', async () => {
    fakeAdapter.ensureLaunchFiles = () => {}
    fakeAdapter.releaseTempFiles = (id: string) => {
      events.push(`release:${id}`)
    }
    const { getBackend } = await import('./terminal-backend-bridge')
    const spy = vi.spyOn(await getBackend(), 'createSession').mockRejectedValueOnce(new Error('duplicate session: ist-demo'))
    try {
      await expect(
        new LoggableSession('demo', mockRegistry()).start({ detach: true, cliType: 'claude', claudeSessionId: 'sid-4' }),
      ).rejects.toThrow(/duplicate session/)
      expect(events).toEqual(['release:sid-4'])
    } finally {
      spy.mockRestore()
    }
  })

  it('stop(): releaseTempFiles(launch_session_id) runs AFTER the kill', async () => {
    fakeAdapter.releaseTempFiles = async (id: string) => {
      events.push(`release:${id}:killsSoFar=${h.calls.filter((c) => c[1] === 'kill-session').length}`)
    }
    tmuxSessionExistsMock.mockResolvedValue(true)
    const reg = mockRegistry({
      loadActiveSession: vi.fn(() => ({
        tmux_session: 'ist-demo', log_dir: '/tmp/ist-test/logs/demo', started_at: 'x',
        current_log_file: 'a.txt', current_timestamp: 'a', cliType: 'claude', launch_session_id: 'sid-5',
      })) as never,
    })
    await new LoggableSession('demo', reg).stop()
    expect(events).toEqual(['release:sid-5:killsSoFar=1'])
  })

  it('stop() of an older record (no launch_session_id) releases nothing; a release error never fails stop()', async () => {
    fakeAdapter.releaseTempFiles = async () => {
      throw new Error('should not be called')
    }
    tmuxSessionExistsMock.mockResolvedValue(true)
    const rec = { tmux_session: 'ist-demo', log_dir: '/l', started_at: 'x', current_log_file: 'a', current_timestamp: 'a', cliType: 'claude' }
    await expect(new LoggableSession('demo', mockRegistry({ loadActiveSession: vi.fn(() => rec) as never })).stop()).resolves.toBeUndefined()
    // with a key, a throwing release is logged, not thrown
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(
      new LoggableSession('demo', mockRegistry({ loadActiveSession: vi.fn(() => ({ ...rec, launch_session_id: 'sid-6' })) as never })).stop(),
    ).resolves.toBeUndefined()
    expect(warn.mock.calls.flat().join(' ')).toMatch(/could not release/)
    warn.mockRestore()
  })
})

// Display title (backend 0.6): getProcessTitle(<name without prefix>, cliType) is passed to
// createSession / attachInteractive / renameSession on every OS (tmux ignores it).
describe('LoggableSession — display title passed to the backend', () => {
  it('createSession gets title = getProcessTitle(name, cliType); tmux argv unchanged', async () => {
    const { getBackend } = await import('./terminal-backend-bridge')
    const spy = vi.spyOn(await getBackend(), 'createSession')
    await new LoggableSession('demo', mockRegistry()).start({ detach: true, cliType: 'codex' as never, cliSessionId: 'sid-1', cwd: '/work/my dir' })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0]).toBe('ist-demo')
    expect(spy.mock.calls[0][1].title).toBe('<codex>demo')
    expect(h.calls[0]).toEqual(L(NEW_SESSION_CMD)) // title does not reach tmux
    spy.mockRestore()
  })

  it('start() interactive attach gets { title }', async () => {
    const { getBackend } = await import('./terminal-backend-bridge')
    const spy = vi.spyOn(await getBackend(), 'attachInteractive').mockResolvedValue(undefined)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    tmuxSessionExistsMock.mockResolvedValueOnce(false).mockResolvedValue(true)
    await new LoggableSession('demo', mockRegistry()).start({ cliType: 'claude', cliSessionId: 'sid-1' })
    expect(spy).toHaveBeenCalledWith({ session: 'ist-demo' }, { title: '<claude>demo' })
    spy.mockRestore()
    vi.mocked(console.log).mockRestore()
  })

  it('attach() gets { title } from the active session cliType', async () => {
    const { getBackend } = await import('./terminal-backend-bridge')
    const spy = vi.spyOn(await getBackend(), 'attachInteractive').mockResolvedValue(undefined)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    tmuxSessionExistsMock.mockResolvedValue(true)
    const reg = mockRegistry({ loadActiveSession: vi.fn(() => ({ tmux_session: 'ist-demo', cliType: 'gemini' })) as never })
    await new LoggableSession('demo', reg).attach()
    expect(spy).toHaveBeenCalledWith({ session: 'ist-demo' }, { title: '<gemini>demo' })
    spy.mockRestore()
    vi.mocked(console.log).mockRestore()
  })

  it('rename() passes { title } built from the NEW name', async () => {
    const fs = await import('fs')
    vi.mocked(fs.existsSync).mockImplementation((p) => !String(p).endsWith('/newname'))
    const { getBackend } = await import('./terminal-backend-bridge')
    const spy = vi.spyOn(await getBackend(), 'renameSession').mockResolvedValue(undefined)
    tmuxSessionExistsMock.mockResolvedValue(true)
    const reg = mockRegistry({
      loadActiveSession: vi.fn(() => ({ tmux_session: 'ist-oldname', cliType: 'codex', current_log_file: 'a.txt' })) as never,
    })
    await LoggableSession.rename('oldname', 'newname', reg).catch(() => {})
    expect(spy).toHaveBeenCalledWith(
      { session: 'ist-oldname' },
      'ist-newname',
      '/tmp/ist-test/logs/newname/a.txt',
      { title: '<codex>newname' },
    )
    spy.mockRestore()
    vi.mocked(fs.existsSync).mockImplementation(() => true)
  })
})
