/**
 * Tests for stop command
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Command } from 'commander'
import { join } from 'path'
import { mkdirSync, rmSync, existsSync } from 'fs'
import { tmpdir } from 'os'

// Mock homedir
const TEST_DIR = join(tmpdir(), `smon-cli-stop-test-${process.pid}`)
const TEST_STATE_DIR = join(TEST_DIR, '.ist', 'smon')

vi.mock('os', async () => {
  const actual = await vi.importActual('os')
  return {
    ...actual,
    homedir: () => TEST_DIR,
  }
})

// Mock execSync for tmux commands
vi.mock('child_process', async () => {
  const actual = await vi.importActual('child_process')
  return {
    ...actual,
    execSync: vi.fn((cmd: string) => {
      if (cmd.includes('tmux display-message')) {
        throw new Error('not in tmux')
      }
      return (actual as any).execSync(cmd)
    }),
  }
})

// Import after mocking
const { registerStopCommand } = await import('../cli/stop.js')
const { saveState, listRunningInstances } = await import('../state/index.js')

describe('stop command', () => {
  let program: Command
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let exitSpy: any
  let consoleSpy: ReturnType<typeof vi.spyOn>
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    // Clean up and create test directory
    if (existsSync(TEST_DIR)) {
      rmSync(TEST_DIR, { recursive: true })
    }
    mkdirSync(TEST_STATE_DIR, { recursive: true })

    program = new Command()
    program.exitOverride()

    // Spy on console and exit
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`process.exit(${code})`)
    }) as never)

    registerStopCommand(program)
  })

  afterEach(() => {
    if (existsSync(TEST_DIR)) {
      rmSync(TEST_DIR, { recursive: true })
    }
    vi.restoreAllMocks()
  })

  describe('registerStopCommand', () => {
    it('should register stop command with correct options', () => {
      const stopCmd = program.commands.find(c => c.name() === 'stop')
      expect(stopCmd).toBeDefined()
      expect(stopCmd?.description()).toBe('Stop smon instances (scoped to current session by default)')
    })

    it('should have --all option', () => {
      const stopCmd = program.commands.find(c => c.name() === 'stop')
      const allOption = stopCmd?.options.find(o => o.long === '--all')
      expect(allOption).toBeDefined()
    })

    it('should have --all-global option', () => {
      const stopCmd = program.commands.find(c => c.name() === 'stop')
      const allGlobalOption = stopCmd?.options.find(o => o.long === '--all-global')
      expect(allGlobalOption).toBeDefined()
    })
  })

  describe('stop --all-global', () => {
    it('should report no instances when none running', async () => {
      try {
        await program.parseAsync(['node', 'smon', 'stop', '--all-global'])
      } catch {
        // May throw due to exitOverride
      }

      expect(consoleSpy).toHaveBeenCalledWith('No smon instances running')
    })
  })

  describe('stop without target', () => {
    it('should show usage error', async () => {
      try {
        await program.parseAsync(['node', 'smon', 'stop'])
      } catch {
        // Expected to throw due to process.exit mock
      }

      expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Usage:'))
    })
  })

  describe('stop by PID', () => {
    it('should fail for non-existent PID', async () => {
      try {
        await program.parseAsync(['node', 'smon', 'stop', '999999'])
      } catch {
        // Expected
      }

      expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to stop'))
    })
  })

  describe('stop by session name', () => {
    it('should fail when no instance watching session', async () => {
      try {
        await program.parseAsync(['node', 'smon', 'stop', 'nonexistent-session'])
      } catch {
        // Expected
      }

      expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('No smon watching session'))
    })
  })

  describe('stop <manager> vs self-watch', () => {
    // The state belongs to THIS test process (alive); intercept SIGTERM so the
    // runner is never signalled, and record what would have been stopped.
    let killed: number[]
    beforeEach(() => {
      killed = []
      const realKill = process.kill.bind(process)
      vi.spyOn(process, 'kill').mockImplementation(((pid: number, sig?: string | number) => {
        if (sig === 'SIGTERM') { killed.push(pid); return true }
        return realKill(pid, sig as any)
      }) as typeof process.kill)
      saveState({
        sessions: ['w1', 'mgr'],
        notifySession: 'mgr',
        interval: 1500,
        roles: { primary: 'both', approve: [], selfWatch: { session: 'mgr', status: 'active' } },
      })
    })

    it('does NOT stop the worker daemon that only self-watches the manager', async () => {
      await expect(program.parseAsync(['node', 'smon', 'stop', 'mgr'])).rejects.toThrow('process.exit(1)')
      expect(killed).toEqual([])
      const errs = consoleErrorSpy.mock.calls.map((c) => String(c[0]))
      expect(errs[0]).toBe('No smon watching session: mgr')
      expect(errs.some((l) => l.includes(`self-watched (approve-only) by PID ${process.pid}`) && l.includes('[w1]'))).toBe(true)
    })

    it('still stops by an explicitly watched worker session', async () => {
      await program.parseAsync(['node', 'smon', 'stop', 'w1'])
      expect(killed).toEqual([process.pid])
    })

    it('a manager listed explicitly (approve group) is still stoppable by name', async () => {
      saveState({
        sessions: ['w1', 'mgr'],
        notifySession: 'mgr',
        interval: 1500,
        roles: { primary: 'both', approve: ['mgr'] },
      })
      await program.parseAsync(['node', 'smon', 'stop', 'mgr'])
      expect(killed).toEqual([process.pid])
    })

    it.each(['active', 'standby'] as const)('a manager-only self-watch daemon (%s) is stopped by `smon stop <manager>`', async (status) => {
      saveState({
        sessions: status === 'active' ? ['mgr'] : [],
        notifySession: 'mgr',
        interval: 1500,
        roles: { primary: 'both', approve: [], selfWatch: { session: 'mgr', status } },
      })
      await program.parseAsync(['node', 'smon', 'stop', 'mgr'])
      expect(killed).toEqual([process.pid])
      expect(consoleSpy.mock.calls.map((c) => String(c[0])).some((l) => l.includes('manager-only self-watch of mgr'))).toBe(true)
    })

    it('stop --all ownership: a role-approve daemon without notify target belongs to the session that launched it', async () => {
      const { belongsToSession } = await import('../state/index.js')
      expect(belongsToSession({ notifySession: 'S' }, 'S')).toBe(true)
      expect(belongsToSession({ notifySession: '', startedBy: 'S' }, 'S')).toBe(true)
      expect(belongsToSession({ notifySession: '', startedBy: 'T' }, 'S')).toBe(false)
      // a daemon notifying someone else is not "mine" just because I launched it
      expect(belongsToSession({ notifySession: 'M', startedBy: 'S' }, 'S')).toBe(false)
    })

    it('standby self-watch (not holding the lock) does not list the manager at all', async () => {
      const { isOnlySelfWatched, explicitSessions } = await import('../state/index.js')
      const inst = { sessions: ['w1'], roles: { primary: 'both' as const, approve: [], selfWatch: { session: 'mgr', status: 'standby' as const } } }
      expect(isOnlySelfWatched(inst, 'mgr')).toBe(false)
      expect(explicitSessions(inst)).toEqual(['w1'])
      expect(listRunningInstances().length).toBe(1)
    })
  })
})
