/**
 * smon-cli 0.8.6: live per-session status (smon-core 0.4.2 live files), unwatched
 * sessions per manager, `smon status -n <manager>` / --json, sbot approver lines.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Command } from 'commander'
import { join } from 'path'
import { mkdirSync, rmSync, existsSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import type { LiveSessionState } from '@ist/smon-core'

const TEST_DIR = join(tmpdir(), `smon-cli-live-test-${process.pid}`)
const LIVE_DIR = join(TEST_DIR, '.ist', 'smon', 'live')

vi.mock('os', async () => {
  const actual = await vi.importActual('os')
  return { ...actual, homedir: () => TEST_DIR }
})

const live = await import('../cli/liveStatus.js')
const status = await import('../cli/status.js')
const { saveState, cleanupState } = await import('../state/index.js')

const NOW = 1_791_624_305_000
const LONG_TARGET = 'Bash: ' + 'x'.repeat(900) + ' END'

function sess(over: Partial<LiveSessionState> & { session: string }): LiveSessionState {
  return {
    state: 'working', waitingSince: null, waitingStatus: null, escalation: null, botJudging: false,
    approvalInFlightSince: null, approvalElapsedMs: null, judgmentTarget: null, longJudgmentNotified: false,
    lastUpdated: NOW, ...over,
  }
}

function writeLive(pid: number, sessions: LiveSessionState[], lastUpdated = NOW, extra: object = {}) {
  mkdirSync(LIVE_DIR, { recursive: true })
  writeFileSync(join(LIVE_DIR, `${pid}.json`), JSON.stringify({ schemaVersion: 1, pid, startedAt: NOW - 60_000, lastUpdated, sessions, ...extra }))
}

beforeEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true })
  mkdirSync(join(TEST_DIR, '.ist', 'smon'), { recursive: true })
  delete process.env.SMON_LIVE_DIR
})
afterEach(() => {
  try { cleanupState() } catch { /* */ }
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true })
  vi.restoreAllMocks()
})

describe('readLiveFiles', () => {
  const alive = (pid: number) => pid !== 999
  it('fresh / stale by age / dead pid / corrupt / unsupported schema', () => {
    writeLive(101, [sess({ session: 'a' })])
    writeLive(102, [sess({ session: 'b' })], NOW - 31_000)
    writeLive(999, [sess({ session: 'c' })])
    writeLive(103, [], NOW, { schemaVersion: 2 })
    writeFileSync(join(LIVE_DIR, '104.json'), '{ corrupt')
    writeFileSync(join(LIVE_DIR, '105.json.tmp.1'), '{}')
    const r = live.readLiveFiles(LIVE_DIR, NOW, alive)
    expect(r.map((x) => [x.pid, x.fresh, x.staleReason])).toEqual([
      [101, true, null],
      [102, false, 'not updated for 31s'],
      [103, false, 'unsupported schemaVersion 2'],
      [104, false, expect.stringMatching(/^unreadable:/)],
      [999, false, 'pid not alive'],
    ])
    expect(r[0].sessions[0].session).toBe('a')
  })

  it('exactly LIVE_STALE_AFTER_MS old is still fresh; missing dir → []', () => {
    writeLive(101, [], NOW - live.LIVE_STALE_AFTER_MS)
    expect(live.readLiveFiles(LIVE_DIR, NOW, () => true)[0].fresh).toBe(true)
    expect(live.readLiveFiles(join(TEST_DIR, 'nope'), NOW)).toEqual([])
  })

  it('SMON_LIVE_DIR overrides the default dir', () => {
    process.env.SMON_LIVE_DIR = '/elsewhere'
    expect(live.liveStateDir()).toBe('/elsewhere')
    delete process.env.SMON_LIVE_DIR
    expect(live.liveStateDir()).toBe(LIVE_DIR)
  })
})

describe('manager resolution', () => {
  it('isesh state manager (string or {value})', () => {
    const dir = join(TEST_DIR, '.ist', 'state', 'sessions')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'w1.json'), JSON.stringify({ manager: 'edu-mgr' }))
    writeFileSync(join(dir, 'w2.json'), JSON.stringify({ manager: { value: 'x-mgr' } }))
    writeFileSync(join(dir, 'w3.json'), '{ bad')
    expect(live.readStateManager('w1')).toBe('edu-mgr')
    expect(live.readStateManager('w2')).toBe('x-mgr')
    expect(live.readStateManager('w3')).toBeNull()
    expect(live.readStateManager('none')).toBeNull()
  })
  it('prefix: longest other running session that is a `<name>-` prefix', () => {
    const running = ['edu-mgr', 'edu-mgr-d', 'edu-mgr-d-concept', 'edumgr']
    expect(live.prefixManager('edu-mgr-d-concept', running)).toBe('edu-mgr-d')
    expect(live.prefixManager('edu-mgr', running)).toBeNull()
    expect(live.prefixManager('edumgr-x', running)).toBe('edumgr')
  })
  it('sbot approver helper sessions are not workers', () => {
    expect(live.isHelperSession('sbot-edu-mgr-approver')).toBe(true)
    expect(live.isHelperSession('edu-mgr-talk')).toBe(false)
  })
})

describe('computeUnwatched', () => {
  const screens: Record<string, string | null> = {
    'edu-mgr-d-concept': 'line\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n',
    'edu-mgr-d-interface': 'idle\n',
    'edu-mgr-d-data': null,
  }
  const deps = {
    listSessions: async () => ['edu-mgr', 'edu-mgr-d-concept', 'edu-mgr-d-interface', 'edu-mgr-d-data', 'edu-mgr-talk', 'sbot-edu-mgr-approver', 'solo', 'smon-mgr', 'smon-mgr-x'],
    managerOf: (s: string) => (s === 'smon-mgr-x' ? 'smon-mgr' : null),
    capture: async (s: string) => (s in screens ? screens[s] : 'plain\n'),
    isLivePrompt: (sc: string) => sc.includes('Do you want'),
  }

  it('running sessions with a manager minus watched; waiting ones carry the full screen', async () => {
    const u = await live.computeUnwatched(new Set(['edu-mgr-talk']), new Map([[7, ['edu-mgr-d-data']]]), deps)
    expect(u.map((x) => [x.manager, x.session, x.managerSource, x.waiting])).toEqual([
      ['edu-mgr', 'edu-mgr-d-concept', 'prefix', true],
      ['edu-mgr', 'edu-mgr-d-data', 'prefix', null],
      ['edu-mgr', 'edu-mgr-d-interface', 'prefix', false],
      ['smon-mgr', 'smon-mgr-x', 'state', false],
    ])
    expect(u[0].screen).toBe(screens['edu-mgr-d-concept'])
    expect(u[2].screen).toBeNull()
    expect(u[1].listedByDaemonWithoutLive).toEqual([7])
  })

  it('filter by manager', async () => {
    const u = await live.computeUnwatched(new Set(), new Map(), deps, 'smon-mgr')
    expect(u.map((x) => x.session)).toEqual(['smon-mgr-x'])
  })
})

describe('formatLiveSession (no truncation)', () => {
  it('working / idle / stopped', () => {
    for (const st of ['working', 'idle', 'stopped'] as const) {
      expect(live.formatLiveSession(sess({ session: 'w', state: st }), NOW)).toEqual([`    w: ${st}`])
    }
  })
  it('waiting:judging — elapsed + full target', () => {
    const l = live.formatLiveSession(sess({
      session: 'w', state: 'waiting', waitingStatus: 'judging', waitingSince: NOW - 123_000,
      botJudging: true, approvalInFlightSince: NOW - 105_000, approvalElapsedMs: 100_000, judgmentTarget: LONG_TARGET, longJudgmentNotified: true,
    }), NOW)
    expect(l[0]).toMatch(/^ {4}w: waiting:judging — sbot judging for 1m 45s \(since .+\), waiting 2m 3s · long-judgment notice sent — leave it alone$/)
    expect(l[1]).toBe(`        target: ${LONG_TARGET}`)
  })
  it('waiting:escalated — when, reason (full), file, delivery', () => {
    const reason = 'needs a human: ' + 'r'.repeat(500)
    const l = live.formatLiveSession(sess({
      session: 'w', state: 'waiting', waitingStatus: 'escalated', waitingSince: NOW - 240_000,
      escalation: { at: NOW - 182_000, reason, file: '/e/w-1.txt', delivery: 'delivered' },
    }), NOW)
    expect(l[0]).toMatch(/w: waiting:escalated — escalated at .+ \(3m 2s ago\), delivery delivered, waiting 4m 0s — needs a human$/)
    expect(l).toContain(`        reason: ${reason}`)
    expect(l).toContain('        file: /e/w-1.txt')
  })
  it('waiting:pending', () => {
    expect(live.formatLiveSession(sess({ session: 'w', state: 'waiting', waitingStatus: 'pending', waitingSince: NOW - 12_000 }), NOW))
      .toEqual(['    w: waiting:pending — not handled yet, waiting 12s'])
  })
})

describe('smon status (live join, -n, --json, sbot approver)', () => {
  const run = async (args: string[]) => {
    const program = new Command()
    program.exitOverride()
    status.registerStatusCommand(program)
    await program.parseAsync(['node', 'smon', 'status', ...args])
  }

  beforeEach(() => {
    status.statusDeps.live = {
      listSessions: async () => ['mgr', 'mgr-w1', 'mgr-w2', 'mgr-lost', 'other-mgr', 'other-mgr-z'],
      managerOf: () => null,
      capture: async (s) => (s === 'mgr-lost' ? 'Do you want to proceed?\n❯ 1. Yes\n' : 'plain\n'),
      isLivePrompt: (sc) => sc.includes('Do you want'),
    }
    status.statusDeps.approverTrust = () => ({ trusted: false, workspace: '/home/u/.ist/sbot/workspace' })
    status.statusDeps.approverPanes = () => [
      { tmuxSession: 'ist--sbot-mgr-w1-approver', cwd: '/proj' },
      { tmuxSession: 'ist--sbot-other-mgr-approver', cwd: '/proj' },
      { tmuxSession: 'ist--sbot-mgr-approver', cwd: '/home/u/.ist/sbot/workspace/' },
    ]
    status.statusDeps.readLive = (now) => live.readLiveFiles(LIVE_DIR, now, () => true)
    saveState({ sessions: ['mgr-w1', 'mgr-w2'], notifySession: 'mgr', interval: 1500 })
    writeLive(process.pid, [
      sess({ session: 'mgr-w1', state: 'waiting', waitingStatus: 'judging', waitingSince: Date.now() - 5000, botJudging: true, approvalInFlightSince: Date.now() - 4000, judgmentTarget: LONG_TARGET }),
      sess({ session: 'mgr-w2', state: 'idle' }),
    ], Date.now())
  })

  it('--json -n mgr: live joined by pid, unwatched (waiting + screen), approver trust + stale approvers of mgr', async () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    await run(['--json', '-n', 'mgr'])
    const j = JSON.parse(String(out.mock.calls[0][0]))
    expect(j.schemaVersion).toBe(1)
    expect(j.filter).toEqual({ manager: 'mgr' })
    expect(j.instances).toHaveLength(1)
    expect(j.instances[0].live.fresh).toBe(true)
    expect(j.instances[0].live.sessions[0]).toMatchObject({ session: 'mgr-w1', waitingStatus: 'judging', judgmentTarget: LONG_TARGET })
    expect(j.unwatched.map((u: any) => [u.session, u.waiting])).toEqual([['mgr-lost', true]])
    expect(j.unwatched[0].screen).toContain('Do you want to proceed?')
    expect(j.sbotApprover).toMatchObject({ trusted: false, setupCommand: 'sbot approver-setup' })
    expect(j.sbotApprover.staleApprovers.map((a: any) => a.tmuxSession)).toEqual(['ist--sbot-mgr-w1-approver'])
  })

  it('--json without -n: every manager; a stale live file does not count as watching', async () => {
    writeLive(process.pid, [sess({ session: 'mgr-w1' })], Date.now() - 60_000)
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    await run(['--json'])
    const j = JSON.parse(String(out.mock.calls[0][0]))
    expect(j.instances[0].live.fresh).toBe(false)
    expect(j.unwatched.map((u: any) => u.session)).toEqual(['mgr-lost', 'mgr-w1', 'mgr-w2', 'other-mgr-z'])
    expect(j.unwatched.find((u: any) => u.session === 'mgr-w1').listedByDaemonWithoutLive).toEqual([process.pid])
    expect(j.sbotApprover.staleApprovers).toHaveLength(2)
  })

  it('text: live lines, unwatched section with the screen, approver untrusted with the command', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await run(['-n', 'mgr'])
    const lines = log.mock.calls.map((c) => String(c[0]))
    expect(lines.some((l) => l.startsWith('  Live:     fresh'))).toBe(true)
    expect(lines.some((l) => l.startsWith('    mgr-w1: waiting:judging — sbot judging'))).toBe(true)
    expect(lines).toContain(`        target: ${LONG_TARGET}`)
    expect(lines).toContain('    mgr-w2: idle')
    expect(lines).toContain('=== Unwatched sessions of mgr (running; no live smon daemon lists them) ===')
    expect(lines.some((l) => l.startsWith('  mgr-lost — ⚠️  WAITING'))).toBe(true)
    expect(lines).toContain('    | Do you want to proceed?')
    expect(lines.some((l) => l.startsWith('sbot approver: untrusted — run once: sbot approver-setup'))).toBe(true)
    expect(lines).toContain('    tmux kill-session -t ist--sbot-mgr-w1-approver    (cwd /proj)')
  })

  it('text -n for a manager without daemons; a daemon without a live file says so', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await run(['-n', 'other-mgr'])
    const lines = log.mock.calls.map((c) => String(c[0]))
    expect(lines).toContain('No smon instances for manager other-mgr')
    expect(lines).toContain('  other-mgr-z — not waiting [manager by name prefix]')
    rmSync(LIVE_DIR, { recursive: true })
    log.mockClear()
    await run([])
    expect(log.mock.calls.map((c) => String(c[0])).some((l) => l.startsWith('  Live:     none — no live state file'))).toBe(true)
  })
})

describe('approverForManager', () => {
  const managerOf = (s: string) => (s === 'w9' ? 'mgr' : null)
  it('the manager itself, its state workers, or a name-prefix worker', () => {
    expect(status.approverForManager('ist--sbot-mgr-approver', 'mgr', managerOf)).toBe(true)
    expect(status.approverForManager('ist--sbot-w9-approver', 'mgr', managerOf)).toBe(true)
    expect(status.approverForManager('ist--sbot-mgr-a-approver', 'mgr', managerOf)).toBe(true)
    expect(status.approverForManager('ist--sbot-other-approver', 'mgr', managerOf)).toBe(false)
  })
})

describe('per-process merge (smon-core 0.4.3 role field)', () => {
  const r = (x: LiveSessionState, role?: string) => ({ ...x, ...(role ? { role } : {}) }) as LiveSessionState

  it('dedupe by session: most urgent entry represents it, every role kept', () => {
    const out = live.dedupeLiveSessions([
      r(sess({ session: 'mgr', state: 'idle' }), 'approve'),
      r(sess({ session: 'mgr', state: 'waiting', waitingStatus: 'judging', botJudging: true, judgmentTarget: 'T' }), 'self-watch'),
      r(sess({ session: 'w1', state: 'working' }), 'primary'),
      r(sess({ session: 'w1', state: 'working' }), 'approve'),
      sess({ session: 'old' }),
    ])
    expect(out.map((x) => [x.session, x.state, x.roles])).toEqual([
      ['mgr', 'waiting', ['self-watch', 'approve']],
      ['w1', 'working', ['primary', 'approve']],
      ['old', 'working', ['primary']],
    ])
    expect(out[0].judgmentTarget).toBe('T')
    expect(out[1].role).toBe('primary')
  })

  it('role tag in text: none for primary only', () => {
    expect(live.formatLiveSession({ ...sess({ session: 'w' }), roles: ['primary'] }, NOW)).toEqual(['    w: working'])
    expect(live.formatLiveSession({ ...sess({ session: 'mgr', state: 'idle' }), roles: ['self-watch'] }, NOW)).toEqual(['    mgr: idle [self-watch]'])
    expect(live.formatLiveSession(r(sess({ session: 'a', state: 'idle' }), 'approve'), NOW)).toEqual(['    a: idle [approve]'])
  })

  it('isPreMergeLiveFile', () => {
    expect(live.isPreMergeLiveFile([{ role: 'primary' }])).toBe(false)
    expect(live.isPreMergeLiveFile([{ role: 'primary' }, {}])).toBe(true)
    expect(live.isPreMergeLiveFile([])).toBe(true)
  })

  describe('status: self-watched managers and their workers are watched', () => {
    const json = async () => {
      const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
      const program = new Command()
      program.exitOverride()
      status.registerStatusCommand(program)
      await program.parseAsync(['node', 'smon', 'status', '--json'])
      const j = JSON.parse(String(out.mock.calls[0][0]))
      out.mockRestore()
      return j
    }
    beforeEach(() => {
      status.statusDeps.live = {
        // youtube-mgr is a manager whose own manager is general-mgr (the real case)
        listSessions: async () => ['general-mgr', 'youtube-mgr', 'youtube-mgr-studio', 'smon-mgr', 'smon-mgr-a', 'smon-mgr-b'],
        managerOf: (x) => ({ 'youtube-mgr': 'general-mgr', 'youtube-mgr-studio': 'youtube-mgr', 'smon-mgr-a': 'smon-mgr', 'smon-mgr-b': 'smon-mgr' } as Record<string, string>)[x] ?? null,
        capture: async () => 'plain\n',
        isLivePrompt: () => false,
      }
      status.statusDeps.approverTrust = () => ({ trusted: true, workspace: '/ws' })
      status.statusDeps.approverPanes = () => []
      status.statusDeps.readLive = (now) => live.readLiveFiles(LIVE_DIR, now, () => true)
    })

    it('0.4.3 merged file: primary + self-watch (+ duplicate) → nothing unwatched, one entry per session', async () => {
      saveState({ sessions: ['youtube-mgr-studio', 'youtube-mgr'], notifySession: 'youtube-mgr', interval: 1500, roles: { primary: 'both', approve: [], selfWatch: { session: 'youtube-mgr', status: 'active' } } })
      writeLive(process.pid, [
        r(sess({ session: 'youtube-mgr-studio', state: 'idle' }), 'primary'),
        r(sess({ session: 'youtube-mgr', state: 'idle' }), 'self-watch'),
        r(sess({ session: 'youtube-mgr', state: 'idle' }), 'approve'),
      ], Date.now())
      const j = await json()
      const l = j.instances[0].live
      expect(l.preMerge).toBe(false)
      expect(l.sessions.map((x: any) => [x.session, x.roles])).toEqual([['youtube-mgr-studio', ['primary']], ['youtube-mgr', ['self-watch', 'approve']]])
      expect(l.watchedPerState).toEqual([])
      expect(j.unwatched.map((u: any) => u.session)).not.toContain('youtube-mgr')
      expect(j.unwatched.map((u: any) => u.session)).not.toContain('youtube-mgr-studio')
    })

    it('pre-0.4.3 file overwritten by the self-watch monitor (only the manager) → its workers still count as watched', async () => {
      saveState({ sessions: ['smon-mgr-a', 'smon-mgr-b', 'smon-mgr'], notifySession: 'smon-mgr', interval: 1500, roles: { primary: 'both', approve: [], selfWatch: { session: 'smon-mgr', status: 'active' } } })
      writeLive(process.pid, [sess({ session: 'smon-mgr', state: 'waiting', waitingStatus: 'pending', waitingSince: Date.now() })], Date.now())
      const j = await json()
      expect(j.instances[0].live).toMatchObject({ preMerge: true, watchedPerState: ['smon-mgr-a', 'smon-mgr-b'] })
      expect(j.unwatched.map((u: any) => u.session).filter((x: string) => x.startsWith('smon-mgr'))).toEqual([])
    })

    it('pre-0.4.3 file overwritten by the primary monitor (no manager) → the active self-watch counts as watched', async () => {
      saveState({ sessions: ['youtube-mgr-studio', 'youtube-mgr'], notifySession: 'youtube-mgr', interval: 1500, roles: { primary: 'both', approve: [], selfWatch: { session: 'youtube-mgr', status: 'active' } } })
      writeLive(process.pid, [sess({ session: 'youtube-mgr-studio', state: 'idle' })], Date.now())
      const j = await json()
      expect(j.instances[0].live.watchedPerState).toEqual(['youtube-mgr'])
      expect(j.unwatched.map((u: any) => u.session)).not.toContain('youtube-mgr')
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const program = new Command()
      program.exitOverride()
      status.registerStatusCommand(program)
      await program.parseAsync(['node', 'smon', 'status'])
      expect(log.mock.calls.map((c) => String(c[0]))).toContain('    also watched (daemon state; not in its live file — smon-core < 0.4.3 daemon, restart it for per-session status): youtube-mgr')
    })

    it('standby self-watch or a stale file does not make the manager watched', async () => {
      saveState({ sessions: ['youtube-mgr-studio'], notifySession: 'youtube-mgr', interval: 1500, roles: { primary: 'both', approve: [], selfWatch: { session: 'youtube-mgr', status: 'standby' } } })
      writeLive(process.pid, [r(sess({ session: 'youtube-mgr-studio' }), 'primary')], Date.now())
      expect((await json()).unwatched.map((u: any) => u.session)).toContain('youtube-mgr')
      saveState({ sessions: ['youtube-mgr-studio', 'youtube-mgr'], notifySession: 'youtube-mgr', interval: 1500, roles: { primary: 'both', approve: [], selfWatch: { session: 'youtube-mgr', status: 'active' } } })
      writeLive(process.pid, [r(sess({ session: 'youtube-mgr-studio' }), 'primary')], Date.now() - 60_000)
      expect((await json()).unwatched.map((u: any) => u.session)).toContain('youtube-mgr')
    })
  })
})
