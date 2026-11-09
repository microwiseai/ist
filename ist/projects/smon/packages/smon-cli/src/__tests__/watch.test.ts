/**
 * Tests for watch command
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { join } from 'path'
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'fs'
import { tmpdir } from 'os'

// Mock homedir for expandPattern tests
const TEST_DIR = join(tmpdir(), `smon-cli-watch-test-${process.pid}`)
const TEST_LOG_DIR = join(TEST_DIR, '.ist', 'logs')

vi.mock('os', async () => {
  const actual = await vi.importActual('os')
  return {
    ...actual,
    homedir: () => TEST_DIR,
  }
})

// Import after mocking
const { expandPattern, isDetectorAgentRunning, normalizeStrategyMode, strategyModeToEntryLevel, buildStructuredResponder } = await import('../cli/watch.js')

const DETECTOR_AGENT_PID_FILE = join(TEST_DIR, '.ist', 'detection-agent.pid')

describe('watch command', () => {
  beforeEach(() => {
    // Clean up and create test directory
    if (existsSync(TEST_DIR)) {
      rmSync(TEST_DIR, { recursive: true })
    }
    mkdirSync(TEST_LOG_DIR, { recursive: true })
  })

  afterEach(() => {
    if (existsSync(TEST_DIR)) {
      rmSync(TEST_DIR, { recursive: true })
    }
  })

  describe('expandPattern', () => {
    it('should return pattern as-is when no wildcard', () => {
      const result = expandPattern('worker-1')
      expect(result).toEqual(['worker-1'])
    })

    it('should handle comma-separated patterns', () => {
      const result = expandPattern('worker-1, worker-2, worker-3')
      expect(result).toEqual(['worker-1', 'worker-2', 'worker-3'])
    })

    it('should expand wildcard patterns', () => {
      // Create mock session directories
      mkdirSync(join(TEST_LOG_DIR, 'worker-1'), { recursive: true })
      mkdirSync(join(TEST_LOG_DIR, 'worker-2'), { recursive: true })
      mkdirSync(join(TEST_LOG_DIR, 'worker-3'), { recursive: true })
      mkdirSync(join(TEST_LOG_DIR, 'manager'), { recursive: true })

      const result = expandPattern('worker-*')
      expect(result.sort()).toEqual(['worker-1', 'worker-2', 'worker-3'])
    })

    it('should return empty array when no matches for wildcard', () => {
      const result = expandPattern('nonexistent-*')
      expect(result).toEqual([])
    })

    it('should handle prefix wildcard', () => {
      mkdirSync(join(TEST_LOG_DIR, 'test-worker-1'), { recursive: true })
      mkdirSync(join(TEST_LOG_DIR, 'prod-worker-1'), { recursive: true })

      const result = expandPattern('test-*')
      expect(result).toEqual(['test-worker-1'])
    })

    it('should handle suffix wildcard', () => {
      mkdirSync(join(TEST_LOG_DIR, 'worker-dev'), { recursive: true })
      mkdirSync(join(TEST_LOG_DIR, 'worker-prod'), { recursive: true })

      const result = expandPattern('*-dev')
      expect(result).toEqual(['worker-dev'])
    })

    it('should handle middle wildcard', () => {
      mkdirSync(join(TEST_LOG_DIR, 'worker-a-test'), { recursive: true })
      mkdirSync(join(TEST_LOG_DIR, 'worker-b-test'), { recursive: true })
      mkdirSync(join(TEST_LOG_DIR, 'manager-test'), { recursive: true })

      const result = expandPattern('worker-*-test')
      expect(result.sort()).toEqual(['worker-a-test', 'worker-b-test'])
    })

    it('should handle comma-separated with wildcards', () => {
      mkdirSync(join(TEST_LOG_DIR, 'worker-1'), { recursive: true })
      mkdirSync(join(TEST_LOG_DIR, 'worker-2'), { recursive: true })
      mkdirSync(join(TEST_LOG_DIR, 'manager-1'), { recursive: true })

      const result = expandPattern('worker-*, manager-*')
      expect(result.sort()).toEqual(['manager-1', 'worker-1', 'worker-2'])
    })

    it('should handle mixed explicit and wildcard patterns', () => {
      mkdirSync(join(TEST_LOG_DIR, 'worker-1'), { recursive: true })

      const result = expandPattern('explicit-session, worker-*')
      expect(result.sort()).toEqual(['explicit-session', 'worker-1'])
    })

    it('should filter empty parts in comma-separated input', () => {
      const result = expandPattern('worker-1, , worker-2, ')
      expect(result).toEqual(['worker-1', 'worker-2'])
    })

    it('should return empty array when LOG_DIR does not exist and pattern has wildcard', () => {
      // Remove the log dir
      rmSync(TEST_LOG_DIR, { recursive: true })

      const result = expandPattern('worker-*')
      expect(result).toEqual([])
    })
  })

  describe('isDetectorAgentRunning', () => {
    it('should return false when PID file does not exist', () => {
      // beforeEach creates .ist dir but no pid file
      expect(existsSync(DETECTOR_AGENT_PID_FILE)).toBe(false)
      expect(isDetectorAgentRunning()).toBe(false)
    })

    it('should return true when PID file points to a live process', () => {
      // Current process is guaranteed alive
      writeFileSync(DETECTOR_AGENT_PID_FILE, String(process.pid))
      expect(isDetectorAgentRunning()).toBe(true)
    })

    it('should return false when PID file points to a stale (dead) process', () => {
      // PID 2^31-1 is effectively never a running process
      writeFileSync(DETECTOR_AGENT_PID_FILE, String(2147483646))
      expect(isDetectorAgentRunning()).toBe(false)
    })
  })

  // ── WS3: 3-level entry tier --strategy normalization ──
  describe('normalizeStrategyMode (WS3 3-value + legacy aliases)', () => {
    it('maps the canonical 3 values', () => {
      expect(normalizeStrategyMode('gate-only')).toBe('gate')
      expect(normalizeStrategyMode('gate-then-bot')).toBe('bot')
      expect(normalizeStrategyMode('bot-first')).toBe('bot-first')
    })

    it('accepts legacy aliases for backward compatibility', () => {
      expect(normalizeStrategyMode('deterministic')).toBe('gate') // → gate-only
      expect(normalizeStrategyMode('session')).toBe('bot')        // → gate-then-bot
      expect(normalizeStrategyMode('bot')).toBe('bot')            // → gate-then-bot
      expect(normalizeStrategyMode('gate')).toBe('gate')
    })

    it('is case-insensitive', () => {
      expect(normalizeStrategyMode('BOT-FIRST')).toBe('bot-first')
      expect(normalizeStrategyMode('Gate-Only')).toBe('gate')
    })

    it('defaults unknown/empty to the safe gate mode', () => {
      expect(normalizeStrategyMode(undefined)).toBe('gate')
      expect(normalizeStrategyMode('')).toBe('gate')
      expect(normalizeStrategyMode('nonsense')).toBe('gate')
    })
  })

  describe('strategyModeToEntryLevel (mode → Approver entryLevel)', () => {
    it('maps each mode to its canonical entry level', () => {
      expect(strategyModeToEntryLevel('gate')).toBe('gate-only')
      expect(strategyModeToEntryLevel('bot')).toBe('gate-then-bot')
      expect(strategyModeToEntryLevel('bot-first')).toBe('bot-first')
    })

    it('round-trips --strategy input to an entry level (incl. aliases)', () => {
      expect(strategyModeToEntryLevel(normalizeStrategyMode('deterministic'))).toBe('gate-only')
      expect(strategyModeToEntryLevel(normalizeStrategyMode('session'))).toBe('gate-then-bot')
      expect(strategyModeToEntryLevel(normalizeStrategyMode('bot-first'))).toBe('bot-first')
    })
  })

  // ── WS4 Track3: structuredResponder assembly (rich-response wiring) ──
  describe('buildStructuredResponder (Approver rich-response callback)', () => {
    const fakeDriver = {
      sendText: async () => {},
      sendEnter: async () => {},
      sendKey: async () => {},
      sendEscape: async () => {},
    } as any

    it('composes respond(session, response, getKeymapFor(cliType), driver)', async () => {
      const keymap = { marker: 'codex-keymap' } as any
      const respondMock = vi.fn(async () => ({ ok: true, ops: ['text:2'] }))
      const getKeymapForMock = vi.fn(() => keymap)

      const sr = buildStructuredResponder(fakeDriver, { respond: respondMock as any, getKeymapFor: getKeymapForMock as any })
      const response = { kind: 'select', index: 2 } as any
      const out = await sr('worker', response, 'codex')

      // keymap resolved by the TARGET session's cliType…
      expect(getKeymapForMock).toHaveBeenCalledWith('codex')
      // …then respond fired with that keymap + the pre-built driver.
      expect(respondMock).toHaveBeenCalledWith('worker', response, keymap, fakeDriver)
      expect(out).toEqual({ ok: true, ops: ['text:2'] })
    })

    it('passes undefined cliType through to getKeymapFor (claude built-in fallback)', async () => {
      const respondMock = vi.fn(async () => ({ ok: true, ops: [] }))
      const getKeymapForMock = vi.fn(() => ({} as any))
      const sr = buildStructuredResponder(fakeDriver, { respond: respondMock as any, getKeymapFor: getKeymapForMock as any })
      await sr('worker', { kind: 'text', text: 'hi' } as any, undefined)
      expect(getKeymapForMock).toHaveBeenCalledWith(undefined)
    })

    it('reuses the SAME driver instance across calls (one driver per watch)', async () => {
      const respondMock = vi.fn((_s: string, _r: any, _k: any, _d: any) => Promise.resolve({ ok: true, ops: [] }))
      const getKeymapForMock = vi.fn(() => ({} as any))
      const sr = buildStructuredResponder(fakeDriver, { respond: respondMock as any, getKeymapFor: getKeymapForMock as any })
      await sr('w', { kind: 'select', index: 1 } as any, 'claude')
      await sr('w', { kind: 'select', index: 2 } as any, 'claude')
      // The 4th arg (driver) is the same instance on every call.
      expect(respondMock).toHaveBeenNthCalledWith(1, 'w', expect.anything(), expect.anything(), fakeDriver)
      expect(respondMock).toHaveBeenNthCalledWith(2, 'w', expect.anything(), expect.anything(), fakeDriver)
    })
  })
})
