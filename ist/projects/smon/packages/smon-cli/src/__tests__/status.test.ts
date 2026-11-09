/**
 * Tests for status command
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Command } from 'commander'
import { join } from 'path'
import { mkdirSync, rmSync, existsSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'

// Mock homedir
const TEST_DIR = join(tmpdir(), `smon-cli-status-test-${process.pid}`)
const TEST_STATE_DIR = join(TEST_DIR, '.ist', 'smon')

vi.mock('os', async () => {
  const actual = await vi.importActual('os')
  return {
    ...actual,
    homedir: () => TEST_DIR,
  }
})

// Import after mocking
const { registerStatusCommand, statusDeps } = await import('../cli/status.js')

// Hermetic: no real tmux / Claude state file (live files are read from TEST_DIR via the mocked homedir).
statusDeps.live = { listSessions: async () => [], managerOf: () => null, capture: async () => null, isLivePrompt: () => false }
statusDeps.approverTrust = () => ({ trusted: true, workspace: '/ws' })
statusDeps.approverPanes = () => []
const { saveState, cleanupState, SMON_SAFETY_FEATURES } = await import('../state/index.js')

describe('status command', () => {
  let program: Command
  let consoleSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    // Clean up and create test directory
    if (existsSync(TEST_DIR)) {
      rmSync(TEST_DIR, { recursive: true })
    }
    mkdirSync(TEST_STATE_DIR, { recursive: true })

    program = new Command()
    program.exitOverride()

    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    registerStatusCommand(program)
  })

  afterEach(() => {
    // Clean up state for current process
    try {
      cleanupState()
    } catch {}

    if (existsSync(TEST_DIR)) {
      rmSync(TEST_DIR, { recursive: true })
    }
    vi.restoreAllMocks()
  })

  describe('registerStatusCommand', () => {
    it('should register status command', () => {
      const statusCmd = program.commands.find(c => c.name() === 'status')
      expect(statusCmd).toBeDefined()
      expect(statusCmd?.description()).toBe('Show running smon instances')
    })
  })

  describe('status with no instances', () => {
    it('should report no instances running', async () => {
      await program.parseAsync(['node', 'smon', 'status'])

      expect(consoleSpy).toHaveBeenCalledWith('No smon instances running')
    })
  })

  describe('status with running instance', () => {
    it('should show instance details', async () => {
      // Save state for current process (simulating running instance)
      saveState({
        sessions: ['worker-1', 'worker-2'],
        notifySession: 'manager',
        interval: 1500,
      })

      await program.parseAsync(['node', 'smon', 'status'])

      expect(consoleSpy).toHaveBeenCalledWith('\n=== Running smon instances ===\n')
      expect(consoleSpy).toHaveBeenCalledWith(`PID ${process.pid}:`)
      expect(consoleSpy).toHaveBeenCalledWith('  Sessions: worker-1, worker-2')
      expect(consoleSpy).toHaveBeenCalledWith('  Notify:   manager')
      expect(consoleSpy).toHaveBeenCalledWith('  Interval: 1500ms')
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringMatching(/Uptime:\s+\d+m \d+s/))
    })

    it('should show multiple instances', async () => {
      // Save state for current process
      saveState({
        sessions: ['worker-1'],
        notifySession: 'manager-1',
        interval: 1500,
      })

      await program.parseAsync(['node', 'smon', 'status'])

      // Should show header and at least one instance
      expect(consoleSpy).toHaveBeenCalledWith('\n=== Running smon instances ===\n')
      expect(consoleSpy).toHaveBeenCalledWith(`PID ${process.pid}:`)
    })
  })

  describe('logFile (daemon log path)', () => {
    const lines = () => consoleSpy.mock.calls.map((c) => String(c[0]))

    it('shows the recorded log file path', async () => {
      saveState({ sessions: ['w'], notifySession: 'm', interval: 1500, logFile: '/x/.ist/smon/logs/smon-2026.log' })
      await program.parseAsync(['node', 'smon', 'status'])
      expect(lines()).toContain('  Log:      /x/.ist/smon/logs/smon-2026.log')
    })

    it('marks a state without logFile (foreground / legacy)', async () => {
      saveState({ sessions: ['w'], notifySession: 'm', interval: 1500 })
      await program.parseAsync(['node', 'smon', 'status'])
      expect(lines().some((l) => l.startsWith('  Log:      (foreground'))).toBe(true)
    })
  })

  describe('uptime calculation', () => {
    it('should display uptime correctly', async () => {
      saveState({
        sessions: ['worker-1'],
        notifySession: 'manager',
        interval: 1500,
      })

      await program.parseAsync(['node', 'smon', 'status'])

      // Uptime should be 0m 0s or close to it
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringMatching(/Uptime:\s+0m \d+s/))
    })
  })

  describe('notify-only / safety features (QA LOW-5c)', () => {
    const lines = () => consoleSpy.mock.calls.map((c) => String(c[0]))

    it('warns about a legacy daemon that does not record safety features', async () => {
      saveState({ sessions: ['w'], notifySession: 'm', interval: 1500 })
      await program.parseAsync(['node', 'smon', 'status'])
      expect(lines().some((l) => l.includes('LEGACY DAEMON (version unknown)') && l.includes('inbox-prompt-guard'))).toBe(true)
      expect(lines()).toContain('  Mode:     normal')
    })

    it('current daemon: no warning; shows NOTIFY-ONLY mode and live per-session markers (incl. unreadable)', async () => {
      const dir = join(TEST_DIR, '.ist', 'state', 'sessions')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'a.json'), JSON.stringify({ 'smon.notifyOnly': true }))
      writeFileSync(join(dir, 'b.json'), '{ corrupt')
      saveState({ sessions: ['a', 'b', 'c'], notifySession: 'm', interval: 1500, notifyOnly: 'cli', version: '9.9.9', features: [...SMON_SAFETY_FEATURES] })
      await program.parseAsync(['node', 'smon', 'status'])
      expect(lines().some((l) => l.includes('LEGACY'))).toBe(false)
      expect(lines()).toContain('  Mode:     NOTIFY-ONLY (cli) — no keys sent')
      const marker = lines().find((l) => l.startsWith('  Notify-only (session marker):'))!
      expect(marker).toContain('a')
      expect(marker).toContain('b (marker unreadable → fail-closed')
      expect(marker).not.toMatch(/\bc\b/)
    })
  })

  describe('roles / self-watch', () => {
    const lines = () => consoleSpy.mock.calls.map((c) => String(c[0]))

    it('legacy daemon (no roles): no role lines', async () => {
      saveState({ sessions: ['w'], notifySession: 'm', interval: 1500 })
      await program.parseAsync(['node', 'smon', 'status'])
      expect(lines().some((l) => l.startsWith('  Roles:') || l.startsWith('  Self-watch:'))).toBe(false)
    })

    it('shows role groups and an active self-watch', async () => {
      saveState({
        sessions: ['w1', 'w2', 'x', 'mgr'], notifySession: 'mgr', interval: 1500,
        roles: { primary: 'both', approve: ['x'], selfWatch: { session: 'mgr', status: 'active' } },
      })
      await program.parseAsync(['node', 'smon', 'status'])
      expect(lines()).toContain('  Roles:    both [w1, w2] · approve [x]')
      expect(lines()).toContain('  Self-watch: mgr — active (approve-only, lock held)')
    })

    it('shows standby self-watch and approve-only daemon without notify target', async () => {
      saveState({ sessions: ['x'], notifySession: '', interval: 1500, roles: { primary: null, approve: ['x'] } })
      await program.parseAsync(['node', 'smon', 'status'])
      expect(lines()).toContain('  Notify:   (none — role approve)')
      expect(lines()).toContain('  Roles:    approve [x]')
      expect(lines()).toContain('  Self-watch: off')
    })
  })
})

describe('status --json', () => {
  let program: Command
  let outSpy: ReturnType<typeof vi.spyOn>
  let logSpy: ReturnType<typeof vi.spyOn>
  const LOG_DIR = join(TEST_DIR, '.ist', 'logs')
  // A PID that cannot exist (above Linux pid_max) → stale entry.
  const DEAD_PID = 4194399

  beforeEach(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true })
    mkdirSync(TEST_STATE_DIR, { recursive: true })
    mkdirSync(LOG_DIR, { recursive: true })
    program = new Command()
    program.exitOverride()
    registerStatusCommand(program)
    outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    try { cleanupState() } catch {}
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true })
    vi.restoreAllMocks()
  })

  const run = async () => {
    await program.parseAsync(['node', 'smon', 'status', '--json'])
    expect(outSpy).toHaveBeenCalledTimes(1)
    expect(logSpy).not.toHaveBeenCalled() // no text output mixed into stdout
    return JSON.parse(String(outSpy.mock.calls[0][0]))
  }

  it('empty state dir → schemaVersion 1, no instances', async () => {
    const j = await run()
    expect(j.schemaVersion).toBe(1)
    expect(Number.isNaN(Date.parse(j.generatedAt))).toBe(false)
    expect(j.instances).toEqual([])
  })

  it('live daemon: patterns kept in sessions, resolved via the watch expander (notify target excluded)', async () => {
    for (const s of ['dash-mgr-a', 'dash-mgr-b', 'dash-mgr-x', 'other']) mkdirSync(join(LOG_DIR, s))
    saveState({
      sessions: ['dash-mgr-a', 'w1', 'dash-mgr-x'], patterns: ['dash-mgr-*', 'w1'], notifySession: 'dash-mgr-x', interval: 1500,
      notifyOnly: 'cli', version: '9.9.9', features: [...SMON_SAFETY_FEATURES], logFile: '/l/smon.log', startedBy: 'dash-mgr-x',
      roles: { primary: 'both', approve: [], selfWatch: { session: 'dash-mgr-x', status: 'active' } },
    })
    const j = await run()
    expect(j.instances).toHaveLength(1)
    const i = j.instances[0]
    expect(i).toMatchObject({
      pid: process.pid, alive: true, error: null, kind: 'watch',
      sessions: ['dash-mgr-*', 'w1'],
      notify: 'dash-mgr-x', intervalMs: 1500, mode: 'notify-only', notifyOnlySource: 'cli',
      logPath: '/l/smon.log', version: '9.9.9', missingSafetyFeatures: [], startedBy: 'dash-mgr-x',
      selfWatch: { session: 'dash-mgr-x', status: 'active' },
      roles: { primary: 'both', approve: [] },
    })
    // recorded (incl. active self-watch) + newly matching dash-mgr-b; 'other' not matched
    expect(i.resolvedSessions).toEqual(['dash-mgr-a', 'w1', 'dash-mgr-x', 'dash-mgr-b'])
    expect(i.roles.primarySessions).toEqual(['dash-mgr-a', 'w1', 'dash-mgr-b'])
    expect(typeof i.uptimeMs).toBe('number')
    expect(i.startedAt).toBe(new Date(i.startedAtMs).toISOString())
  })

  it('legacy daemon: roles/selfWatch null, missing features listed, mode normal, logPath null', async () => {
    saveState({ sessions: ['w'], notifySession: 'm', interval: 1500 })
    const i = (await run()).instances[0]
    expect(i).toMatchObject({ roles: null, selfWatch: null, mode: 'normal', logPath: null, version: null, sessions: ['w'], resolvedSessions: ['w'] })
    expect(i.missingSafetyFeatures).toEqual([...SMON_SAFETY_FEATURES])
  })

  it('strategy + strategySource as recorded by the daemon; null when a legacy daemon did not record them', async () => {
    saveState({ sessions: ['w'], notifySession: 'm', interval: 1500, strategy: 'gate-then-bot', strategySource: 'config-default' })
    expect((await run()).instances[0]).toMatchObject({ strategy: 'gate-then-bot', strategySource: 'config-default' })
    outSpy.mockClear()
    saveState({ sessions: ['w'], notifySession: 'm', interval: 1500, strategy: 'deterministic', strategySource: 'explicit' })
    expect((await run()).instances[0]).toMatchObject({ strategy: 'deterministic', strategySource: 'explicit' })
    outSpy.mockClear()
    saveState({ sessions: ['w'], notifySession: 'm', interval: 1500 })
    expect((await run()).instances[0]).toMatchObject({ strategy: null, strategySource: null })
  })

  it('dead PID and corrupt state files are reported (alive:false / error), not hidden or deleted', async () => {
    writeFileSync(join(TEST_STATE_DIR, `${DEAD_PID}.json`), JSON.stringify({ pid: DEAD_PID, sessions: ['orphan-w'], notifySession: 'gone-mgr', startedAt: 1, interval: 1500 }))
    writeFileSync(join(TEST_STATE_DIR, `${DEAD_PID - 1}.json`), '{ corrupt')
    const j = await run()
    const dead = j.instances.find((x: any) => x.pid === DEAD_PID)
    expect(dead).toMatchObject({ alive: false, error: null, notify: 'gone-mgr', resolvedSessions: ['orphan-w'], uptimeMs: null })
    const bad = j.instances.find((x: any) => x.pid === DEAD_PID - 1)
    expect(bad.alive).toBe(false)
    expect(bad.error).toMatch(/^corrupt state file/)
    expect(bad.kind).toBeNull()
    // read-only: files still there (text `smon status` keeps cleaning them up)
    expect(existsSync(join(TEST_STATE_DIR, `${DEAD_PID}.json`))).toBe(true)
    expect(existsSync(join(TEST_STATE_DIR, `${DEAD_PID - 1}.json`))).toBe(true)
  })

  it('text status still cleans up stale entries', async () => {
    writeFileSync(join(TEST_STATE_DIR, `${DEAD_PID}.json`), JSON.stringify({ pid: DEAD_PID, sessions: ['w'], notifySession: 'm', startedAt: 1, interval: 1500 }))
    await program.parseAsync(['node', 'smon', 'status'])
    expect(logSpy).toHaveBeenCalledWith('No smon instances running')
    expect(existsSync(join(TEST_STATE_DIR, `${DEAD_PID}.json`))).toBe(false)
  })

  it('collector: kind collector, no sessions, no mode', async () => {
    saveState({ sessions: [], notifySession: '', interval: 2000, kind: 'collector' })
    const i = (await run()).instances[0]
    expect(i).toMatchObject({ kind: 'collector', sessions: [], resolvedSessions: [], notify: null, mode: null, missingSafetyFeatures: [] })
  })
})

describe('formatRoleLines', async () => {
  const { formatRoleLines } = await import('../cli/status.js')
  it('standby self-watch is labelled and not counted as a primary session', () => {
    expect(formatRoleLines({ sessions: ['w'], roles: { primary: 'notify', approve: [], selfWatch: { session: 'mgr', status: 'standby' } } })).toEqual([
      '  Roles:    notify [w]',
      '  Self-watch: mgr — standby (another daemon holds it, or retrying)',
    ])
  })
})
