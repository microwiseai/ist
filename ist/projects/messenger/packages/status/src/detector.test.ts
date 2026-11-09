/**
 * Detector Tests - Waiting State Logic (detector-client based)
 *
 * Tests that:
 * - idle → waiting: false (can deliver)
 * - active → waiting: false (can deliver - queues in tmux buffer)
 * - waiting (permission) → waiting: true (cannot deliver)
 * - waiting (question) → waiting: true (cannot deliver)
 * - session not found → waiting: false (optimistic)
 * - connection error → waiting: false (optimistic)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Mock detector-client
const mockGetStatus = vi.fn()
const mockConnect = vi.fn().mockResolvedValue(undefined)
const mockDisconnect = vi.fn()
let mockIsConnected = false

vi.mock('@ist/detector-client', () => ({
  DetectionClient: vi.fn().mockImplementation(() => ({
    getStatus: mockGetStatus,
    connect: mockConnect,
    disconnect: mockDisconnect,
    get isConnected() { return mockIsConnected },
  })),
}))

import { isSessionWaiting, clearDetectors } from './detector'

describe('isSessionWaiting', () => {
  beforeEach(() => {
    clearDetectors()
    mockGetStatus.mockReset()
    mockConnect.mockReset().mockResolvedValue(undefined)
    mockIsConnected = true
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  describe('idle state', () => {
    it('should return waiting: false for idle state', async () => {
      mockGetStatus.mockReturnValue({
        primary: 'idle',
        detail: null,
        health: 'healthy',
      })

      const result = await isSessionWaiting('test-session')

      expect(result.waiting).toBe(false)
    })
  })

  describe('active state', () => {
    it('should return waiting: false for active state (CAN deliver)', async () => {
      mockGetStatus.mockReturnValue({
        primary: 'active',
        detail: null,
        health: 'healthy',
      })

      const result = await isSessionWaiting('test-session')

      // KEY: active state should NOT block delivery!
      // Messages queue in tmux buffer and are processed when Claude becomes idle
      expect(result.waiting).toBe(false)
    })

    it('should return waiting: false for active state with null detail (CAN deliver)', async () => {
      mockGetStatus.mockReturnValue({
        primary: 'active',
        detail: null,
        health: 'healthy',
      })

      const result = await isSessionWaiting('test-session')

      expect(result.waiting).toBe(false)
    })
  })

  describe('waiting state', () => {
    it('should return waiting: true for waiting state (CANNOT deliver)', async () => {
      mockGetStatus.mockReturnValue({
        primary: 'waiting',
        detail: null,
        health: 'healthy',
      })

      const result = await isSessionWaiting('test-session')

      // Permission dialog would receive the input instead of Claude
      expect(result.waiting).toBe(true)
      expect(result.detail).toBe('permission')
      expect(result.hint).toMatch(/nothing was sent/)
      expect(result.hint).toMatch(/If it is yours to decide, answer it \(key \/ send --no-enter\), then send again\./)
      expect(result.hint).toMatch(/If not, report it to your manager\./)
      expect(result.hint).not.toMatch(/--expect/)
      expect(result.hint).not.toMatch(/approver/)
      expect(result.hint).not.toMatch(/imessenger approve/)
      expect(result.hint).not.toMatch(/press the option/i)
      expect(result.hint).not.toMatch(/foreman/)
    })
  })

  describe('session not found', () => {
    it('should return waiting: false when session is not known to server', async () => {
      mockGetStatus.mockReturnValue(undefined)

      const result = await isSessionWaiting('unknown-session')

      // Optimistic: assume not waiting so messages can be sent
      expect(result.waiting).toBe(false)
    })
  })

  describe('connection error', () => {
    it('should return waiting: false on connection error', async () => {
      mockConnect.mockRejectedValue(new Error('connection failed'))
      mockIsConnected = false

      const result = await isSessionWaiting('test-session')

      // On error, assume not waiting (optimistic)
      expect(result.waiting).toBe(false)
    })
  })
})
