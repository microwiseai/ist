import { describe, it, expect, vi, beforeEach } from 'vitest'
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, unlinkSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

// Mock fs module
vi.mock('fs', () => ({
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  readFileSync: vi.fn(),
  readdirSync: vi.fn(() => []),
  unlinkSync: vi.fn(),
  renameSync: vi.fn(),
}))

import {
  saveState,
  cleanupState,
  listRunningInstances,
  findInstancesBySession,
  stopInstance,
  findInstancesByNotifySession,
  takeOwnLogFile,
  findDuplicateWatchers,
  isExplicitlyWatchedElsewhere,
  type SmonState,
} from '../state/index.js'

const STATE_DIR = join(homedir(), '.ist', 'smon')

describe('state management', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('saveState', () => {
    it('should create state directory if not exists', () => {
      vi.mocked(existsSync).mockReturnValue(false)
      saveState({
        sessions: ['test-worker'],
        notifySession: 'test-mgr',
        interval: 1000,
      })
      expect(mkdirSync).toHaveBeenCalledWith(STATE_DIR, { recursive: true })
    })

    it('should write state file with pid and timestamp', () => {
      vi.mocked(existsSync).mockReturnValue(true)
      saveState({
        sessions: ['worker1', 'worker2'],
        notifySession: 'manager',
        interval: 2000,
      })
      expect(writeFileSync).toHaveBeenCalled()
      const [, content] = vi.mocked(writeFileSync).mock.calls[0]
      const parsed = JSON.parse(content as string)
      expect(parsed.sessions).toEqual(['worker1', 'worker2'])
      expect(parsed.notifySession).toBe('manager')
      expect(parsed.pid).toBe(process.pid)
    })
  })

  describe('cleanupState', () => {
    it('should remove state file if exists', () => {
      vi.mocked(existsSync).mockReturnValue(true)
      cleanupState()
      expect(unlinkSync).toHaveBeenCalled()
    })

    it('should not throw if state file does not exist', () => {
      vi.mocked(existsSync).mockReturnValue(false)
      expect(() => cleanupState()).not.toThrow()
    })
  })

  describe('listRunningInstances', () => {
    it('should return empty array when no state files', () => {
      vi.mocked(existsSync).mockReturnValue(true)
      vi.mocked(readdirSync).mockReturnValue([])
      const result = listRunningInstances()
      expect(result).toEqual([])
    })
  })

  describe('stopInstance', () => {
    it('should return false if process does not exist', () => {
      const originalKill = process.kill
      process.kill = vi.fn(() => { throw new Error('ESRCH') }) as any
      const result = stopInstance(99999)
      expect(result).toBe(false)
      process.kill = originalKill
    })
  })
})

describe('takeOwnLogFile', () => {
  it('reads SMON_LOG_FILE once, removes it from env (not inherited by children), and caches it', () => {
    process.env.SMON_LOG_FILE = '/h/.ist/smon/logs/smon-x.log'
    expect(takeOwnLogFile()).toBe('/h/.ist/smon/logs/smon-x.log')
    expect(process.env.SMON_LOG_FILE).toBeUndefined()
    process.env.SMON_LOG_FILE = '/other.log' // e.g. set later by someone else
    expect(takeOwnLogFile()).toBe('/h/.ist/smon/logs/smon-x.log')
    delete process.env.SMON_LOG_FILE
  })
})

describe('B1 (2026-10-24): duplicate guard ignores self-watch-only daemons', () => {
  const inst = (pid: number, sessions: string[], roles?: SmonState['roles']): SmonState =>
    ({ pid, sessions, notifySession: 'x', interval: 1000, startedAt: 0, ...(roles ? { roles } : {}) }) as SmonState
  // PID 10 self-watches mgr (manager-only daemon); PID 20 watches w1 explicitly and self-watches mgr2.
  const selfOnly = inst(10, ['mgr'], { primary: null, approve: [], selfWatch: { session: 'mgr', status: 'active' } })
  const explicitW1 = inst(20, ['w1', 'mgr2'], { primary: 'both', approve: [], selfWatch: { session: 'mgr2', status: 'active' } })
  const explicitMgr = inst(30, ['mgr'], { primary: 'both', approve: [], selfWatch: null })
  const find = (list: SmonState[]) => (s: string) => list.filter((i) => i.sessions.includes(s))

  it('(a) explicit watch of a manager another daemon only self-watches → not a duplicate', () => {
    expect(findDuplicateWatchers(['mgr'], null, find([selfOnly]))).toEqual([])
    expect(findDuplicateWatchers(['mgr2'], null, find([explicitW1]))).toEqual([])
    // … and the self-watch lock treats it as explicitly watched elsewhere → yields
    expect(isExplicitlyWatchedElsewhere('mgr', 10, find([selfOnly, explicitMgr]))).toBe(true)
    expect(isExplicitlyWatchedElsewhere('mgr', 30, find([selfOnly, explicitMgr]))).toBe(false)
  })

  it('(b) explicit vs explicit is still refused', () => {
    expect(findDuplicateWatchers(['w1'], null, find([explicitW1]))).toEqual([{ session: 'w1', pid: 20 }])
    expect(findDuplicateWatchers(['mgr'], null, find([selfOnly, explicitMgr]))).toEqual([{ session: 'mgr', pid: 30 }])
  })

  it('a manager listed explicitly AND as self-watch target (approve group) by the same daemon counts as explicit', () => {
    const both = inst(40, ['mgr'], { primary: null, approve: ['mgr'], selfWatch: { session: 'mgr', status: 'active' } })
    expect(findDuplicateWatchers(['mgr'], null, find([both]))).toEqual([{ session: 'mgr', pid: 40 }])
  })

  it('manager-only daemon is still refused while another daemon self-watches the manager', () => {
    expect(findDuplicateWatchers([], 'mgr', find([selfOnly]))).toEqual([{ session: 'mgr', pid: 10 }])
  })

  it('a self-watch daemon does not count other self-watch-only daemons as explicit (no mutual yield)', () => {
    const otherSelf = inst(11, ['mgr'], { primary: null, approve: [], selfWatch: { session: 'mgr', status: 'active' } })
    expect(isExplicitlyWatchedElsewhere('mgr', 10, find([selfOnly, otherSelf]))).toBe(false)
  })
})

