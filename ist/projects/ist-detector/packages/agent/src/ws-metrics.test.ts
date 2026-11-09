/**
 * WsMetrics tests
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { WsMetrics, formatBytes } from './ws-metrics.js'
import type { WsSnapshot, DangerLevel, TimeSeriesEntry } from './ws-metrics.js'

describe('WsMetrics', () => {
  let metrics: WsMetrics

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    metrics = new WsMetrics({ windowMs: 10_000, maxSamples: 1000, maxCaptureSamples: 1000, maxHistoryEntries: 10 })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // ========================================================================
  // Construction
  // ========================================================================

  describe('constructor', () => {
    it('should use default config values', () => {
      const m = new WsMetrics()
      const snap = m.snapshot()
      expect(snap.windowMs).toBe(30_000)
      expect(snap.totalMessages).toBe(0)
    })

    it('should accept custom config', () => {
      const m = new WsMetrics({ windowMs: 5000, maxSamples: 100, maxCaptureSamples: 50, maxHistoryEntries: 20 })
      const snap = m.snapshot()
      expect(snap.windowMs).toBe(5000)
    })
  })

  // ========================================================================
  // Empty state
  // ========================================================================

  describe('empty state', () => {
    it('should return zeroed snapshot when no samples recorded', () => {
      const snap = metrics.snapshot()

      expect(snap.totalMessages).toBe(0)
      expect(snap.messagesPerSec).toBe(0)
      expect(snap.totalBytes).toBe(0)
      expect(snap.bytesPerSec).toBe(0)
      expect(snap.msgSizeAvg).toBe(0)
      expect(snap.msgSizeMax).toBe(0)
      expect(snap.msgSizeP95).toBe(0)
      expect(snap.activeSessions).toBe(0)
      expect(Object.keys(snap.perSession)).toHaveLength(0)
      expect(snap.burstCount).toBe(0)
      expect(snap.burstMessagesRatio).toBe(0)
      expect(snap.bufferedAmountMax).toBe(0)
      expect(snap.bufferedAmountAvg).toBe(0)
      expect(snap.skippedByBackpressure).toBe(0)
      expect(snap.retryCount).toBe(0)
      // New fields
      expect(snap.totalCaptures).toBe(0)
      expect(snap.contentChangedCount).toBe(0)
      expect(snap.contentChangedRatio).toBe(0)
      expect(snap.sourceBreakdown).toEqual({ filewatch: 0, poll: 0, heartbeat: 0 })
      expect(snap.sendIntervalAvg).toBe(0)
      expect(snap.sendIntervalMin).toBe(0)
      expect(snap.sendIntervalP10).toBe(0)
    })

    it('should report safe danger level when empty', () => {
      expect(metrics.getDangerLevel()).toBe('safe')
    })
  })

  // ========================================================================
  // recordSend
  // ========================================================================

  describe('recordSend', () => {
    it('should count messages and bytes', () => {
      metrics.recordSend('session-a', 500, false)
      metrics.recordSend('session-a', 300, false)

      const snap = metrics.snapshot()
      expect(snap.totalMessages).toBe(2)
      expect(snap.totalBytes).toBe(800)
    })

    it('should calculate messagesPerSec over window', () => {
      for (let i = 0; i < 10; i++) {
        metrics.recordSend('s', 100, false)
      }

      const snap = metrics.snapshot()
      expect(snap.messagesPerSec).toBe(1) // 10 / 10s
    })

    it('should track per-session stats', () => {
      metrics.recordSend('worker-a', 400, false)
      metrics.recordSend('worker-a', 600, false)
      metrics.recordSend('worker-b', 200, false)

      const snap = metrics.snapshot()
      expect(snap.activeSessions).toBe(2)
      expect(snap.perSession['worker-a'].messages).toBe(2)
      expect(snap.perSession['worker-a'].bytes).toBe(1000)
      expect(snap.perSession['worker-a'].avgSize).toBe(500)
      expect(snap.perSession['worker-b'].messages).toBe(1)
    })

    it('should track burst vs non-burst messages', () => {
      metrics.recordSend('s', 100, true)
      metrics.recordSend('s', 100, true)
      metrics.recordSend('s', 100, false)

      const snap = metrics.snapshot()
      expect(snap.burstMessagesRatio).toBeCloseTo(0.67, 1)
    })

    it('should calculate message size statistics', () => {
      metrics.recordSend('s', 100, false)
      metrics.recordSend('s', 200, false)
      metrics.recordSend('s', 300, false)
      metrics.recordSend('s', 400, false)
      metrics.recordSend('s', 1000, false)

      const snap = metrics.snapshot()
      expect(snap.msgSizeAvg).toBe(400)
      expect(snap.msgSizeMax).toBe(1000)
      expect(snap.msgSizeP95).toBe(1000)
    })

    it('should calculate p95 with larger sample', () => {
      for (let i = 0; i < 19; i++) {
        metrics.recordSend('s', 100, false)
      }
      metrics.recordSend('s', 5000, false)

      const snap = metrics.snapshot()
      expect(snap.msgSizeMax).toBe(5000)
      expect(snap.msgSizeP95).toBe(100)

      const m2 = new WsMetrics({ windowMs: 10_000, maxSamples: 1000 })
      for (let i = 0; i < 10; i++) {
        m2.recordSend('s', 100, false)
      }
      for (let i = 0; i < 10; i++) {
        m2.recordSend('s', 5000, false)
      }
      const snap2 = m2.snapshot()
      expect(snap2.msgSizeP95).toBe(5000)
    })
  })

  // ========================================================================
  // recordCapture & content change ratio
  // ========================================================================

  describe('recordCapture', () => {
    it('should track content changed ratio', () => {
      metrics.recordCapture('s1', true, 'filewatch')
      metrics.recordCapture('s1', true, 'filewatch')
      metrics.recordCapture('s1', false, 'filewatch')
      metrics.recordCapture('s1', false, 'filewatch')

      const snap = metrics.snapshot()
      expect(snap.totalCaptures).toBe(4)
      expect(snap.contentChangedCount).toBe(2)
      expect(snap.contentChangedRatio).toBe(0.5)
    })

    it('should track source breakdown', () => {
      metrics.recordCapture('s1', true, 'filewatch')
      metrics.recordCapture('s1', true, 'filewatch')
      metrics.recordCapture('s2', false, 'poll')
      metrics.recordCapture('s3', true, 'heartbeat')

      const snap = metrics.snapshot()
      expect(snap.sourceBreakdown.filewatch).toBe(2)
      expect(snap.sourceBreakdown.poll).toBe(1)
      expect(snap.sourceBreakdown.heartbeat).toBe(1)
    })

    it('should respect sliding window', () => {
      metrics.recordCapture('s1', true, 'filewatch')

      vi.advanceTimersByTime(11_000)

      const snap = metrics.snapshot()
      expect(snap.totalCaptures).toBe(0)
      expect(snap.contentChangedRatio).toBe(0)
    })

    it('should handle all-unchanged captures', () => {
      metrics.recordCapture('s1', false, 'poll')
      metrics.recordCapture('s1', false, 'poll')
      metrics.recordCapture('s1', false, 'poll')

      const snap = metrics.snapshot()
      expect(snap.contentChangedRatio).toBe(0)
    })

    it('should handle all-changed captures', () => {
      metrics.recordCapture('s1', true, 'filewatch')
      metrics.recordCapture('s1', true, 'poll')

      const snap = metrics.snapshot()
      expect(snap.contentChangedRatio).toBe(1)
    })
  })

  // ========================================================================
  // Send interval distribution
  // ========================================================================

  describe('send intervals', () => {
    it('should track intervals between consecutive sends for same session', () => {
      metrics.recordSend('s1', 100, false)
      vi.advanceTimersByTime(200)
      metrics.recordSend('s1', 100, false)
      vi.advanceTimersByTime(300)
      metrics.recordSend('s1', 100, false)

      const snap = metrics.snapshot()
      // Two intervals: 200ms and 300ms
      expect(snap.sendIntervalAvg).toBe(250)
      expect(snap.sendIntervalMin).toBe(200)
    })

    it('should track per-session independently', () => {
      metrics.recordSend('s1', 100, false)
      vi.advanceTimersByTime(100)
      metrics.recordSend('s2', 100, false)  // first for s2, no interval
      vi.advanceTimersByTime(100)
      metrics.recordSend('s1', 100, false)  // 200ms after first s1
      vi.advanceTimersByTime(50)
      metrics.recordSend('s2', 100, false)  // 150ms after first s2

      const snap = metrics.snapshot()
      // Intervals: s1=200, s2=150
      expect(snap.sendIntervalAvg).toBe(175) // (200+150)/2
      expect(snap.sendIntervalMin).toBe(150)
    })

    it('should calculate P10 correctly', () => {
      // Create 20 intervals: 10ms, 20ms, ..., 200ms
      metrics.recordSend('s', 100, false)
      for (let i = 1; i <= 20; i++) {
        vi.advanceTimersByTime(i * 10)
        metrics.recordSend('s', 100, false)
      }

      const snap = metrics.snapshot()
      // Intervals: [10, 20, 30, ..., 200]
      // P10 index: ceil(0.10 * 20) - 1 = 1 → sorted[1] = 20
      expect(snap.sendIntervalP10).toBe(20)
      expect(snap.sendIntervalMin).toBe(10)
    })

    it('should return 0 when no intervals recorded', () => {
      // Single send = no interval
      metrics.recordSend('s', 100, false)

      const snap = metrics.snapshot()
      expect(snap.sendIntervalAvg).toBe(0)
      expect(snap.sendIntervalMin).toBe(0)
      expect(snap.sendIntervalP10).toBe(0)
    })

    it('should be cleared on rotate', () => {
      metrics.recordSend('s', 100, false)
      vi.advanceTimersByTime(100)
      metrics.recordSend('s', 100, false)

      // Before rotate: interval of 100ms
      expect(metrics.snapshot().sendIntervalAvg).toBe(100)

      metrics.rotate()

      // After rotate: sendIntervals cleared, but lastSendTimestamps persists
      // No new sends yet, so no intervals
      expect(metrics.snapshot().sendIntervalAvg).toBe(0)

      // New send creates a fresh interval from lastSendTimestamps
      vi.advanceTimersByTime(250)
      metrics.recordSend('s', 100, false)
      expect(metrics.snapshot().sendIntervalAvg).toBe(250)
    })
  })

  // ========================================================================
  // Sliding window behavior
  // ========================================================================

  describe('sliding window', () => {
    it('should exclude samples older than windowMs', () => {
      metrics.recordSend('s', 100, false)

      vi.advanceTimersByTime(11_000)

      const snap = metrics.snapshot()
      expect(snap.totalMessages).toBe(0)
      expect(snap.activeSessions).toBe(0)
    })

    it('should include recent samples and exclude old ones', () => {
      metrics.recordSend('old', 100, false)

      vi.advanceTimersByTime(8_000)
      metrics.recordSend('new', 200, false)

      vi.advanceTimersByTime(3_000)

      const snap = metrics.snapshot()
      expect(snap.totalMessages).toBe(1)
      expect(snap.activeSessions).toBe(1)
      expect(snap.perSession['new']).toBeDefined()
      expect(snap.perSession['old']).toBeUndefined()
    })
  })

  // ========================================================================
  // Ring buffer overflow
  // ========================================================================

  describe('ring buffer', () => {
    it('should handle overflow by wrapping around', () => {
      const small = new WsMetrics({ windowMs: 10_000, maxSamples: 5 })

      for (let i = 0; i < 8; i++) {
        small.recordSend(`s${i}`, 100, false)
      }

      const snap = small.snapshot()
      expect(snap.totalMessages).toBe(5)
    })

    it('should retain correct data after wrap', () => {
      const small = new WsMetrics({ windowMs: 10_000, maxSamples: 3 })

      small.recordSend('first', 100, false)
      small.recordSend('second', 200, false)
      small.recordSend('third', 300, false)
      small.recordSend('fourth', 400, false)

      const snap = small.snapshot()
      expect(snap.totalMessages).toBe(3)
      expect(snap.perSession['first']).toBeUndefined()
      expect(snap.perSession['fourth']).toBeDefined()
      expect(snap.perSession['fourth'].bytes).toBe(400)
    })

    it('should handle capture ring buffer overflow', () => {
      const small = new WsMetrics({ windowMs: 10_000, maxCaptureSamples: 3 })

      small.recordCapture('s1', true, 'filewatch')
      small.recordCapture('s2', false, 'poll')
      small.recordCapture('s3', true, 'heartbeat')
      small.recordCapture('s4', false, 'filewatch') // overwrites s1

      const snap = small.snapshot()
      expect(snap.totalCaptures).toBe(3)
    })
  })

  // ========================================================================
  // Counters (burst, backpressure, retry)
  // ========================================================================

  describe('counters', () => {
    it('should count burst entries', () => {
      metrics.recordBurstEntry()
      metrics.recordBurstEntry()
      metrics.recordBurstEntry()

      const snap = metrics.snapshot()
      expect(snap.burstCount).toBe(3)
    })

    it('should count backpressure skips', () => {
      metrics.recordBackpressureSkip()
      metrics.recordBackpressureSkip()

      const snap = metrics.snapshot()
      expect(snap.skippedByBackpressure).toBe(2)
    })

    it('should count retries', () => {
      metrics.recordRetry()

      const snap = metrics.snapshot()
      expect(snap.retryCount).toBe(1)
    })
  })

  // ========================================================================
  // Buffered amount tracking
  // ========================================================================

  describe('bufferedAmount', () => {
    it('should track max and average', () => {
      metrics.recordBufferedAmount(1000)
      metrics.recordBufferedAmount(5000)
      metrics.recordBufferedAmount(2000)

      const snap = metrics.snapshot()
      expect(snap.bufferedAmountMax).toBe(5000)
      expect(snap.bufferedAmountAvg).toBe(2667)
    })

    it('should handle empty buffered amounts', () => {
      const snap = metrics.snapshot()
      expect(snap.bufferedAmountMax).toBe(0)
      expect(snap.bufferedAmountAvg).toBe(0)
    })

    it('should cap stored amounts to prevent unbounded growth', () => {
      for (let i = 0; i < 1100; i++) {
        metrics.recordBufferedAmount(i)
      }

      const snap = metrics.snapshot()
      expect(snap.bufferedAmountMax).toBeGreaterThan(0)
    })
  })

  // ========================================================================
  // Connection counts
  // ========================================================================

  describe('setConnectionCounts', () => {
    it('should reflect in snapshot', () => {
      metrics.setConnectionCounts(2, 3)

      const snap = metrics.snapshot()
      expect(snap.openConnections).toBe(2)
      expect(snap.totalConnections).toBe(3)
    })
  })

  // ========================================================================
  // rotate
  // ========================================================================

  describe('rotate', () => {
    it('should reset counters but keep ring buffer samples', () => {
      metrics.recordSend('s', 100, false)
      metrics.recordBurstEntry()
      metrics.recordBackpressureSkip()
      metrics.recordRetry()
      metrics.recordBufferedAmount(5000)

      metrics.rotate()

      const snap = metrics.snapshot()
      expect(snap.totalMessages).toBe(1)
      expect(snap.burstCount).toBe(0)
      expect(snap.skippedByBackpressure).toBe(0)
      expect(snap.retryCount).toBe(0)
      expect(snap.bufferedAmountMax).toBe(0)
    })

    it('should push to history on rotate', () => {
      metrics.recordSend('s', 100, false)
      metrics.rotate()

      const history = metrics.getHistory()
      expect(history).toHaveLength(1)
      expect(history[0].messagesPerSec).toBeGreaterThan(0)
    })
  })

  // ========================================================================
  // Time-series history
  // ========================================================================

  describe('history', () => {
    it('should return empty array when no rotations', () => {
      expect(metrics.getHistory()).toHaveLength(0)
    })

    it('should accumulate entries on each rotate', () => {
      for (let i = 0; i < 5; i++) {
        metrics.recordSend('s', 100 * (i + 1), false)
        vi.advanceTimersByTime(1000)
        metrics.rotate()
      }

      const history = metrics.getHistory()
      expect(history).toHaveLength(5)
      // Should be ordered oldest first
      expect(history[0].timestamp).toBeLessThan(history[4].timestamp)
    })

    it('should wrap around when exceeding maxHistoryEntries', () => {
      // maxHistoryEntries = 10
      for (let i = 0; i < 15; i++) {
        metrics.recordSend('s', 100, false)
        vi.advanceTimersByTime(1000)
        metrics.rotate()
      }

      const history = metrics.getHistory()
      expect(history).toHaveLength(10)
      // Oldest should be entry #5 (entries 0-4 were overwritten)
    })

    it('should include contentChangedRatio in history entries', () => {
      metrics.recordCapture('s1', true, 'filewatch')
      metrics.recordCapture('s1', false, 'poll')
      metrics.rotate()

      const history = metrics.getHistory()
      expect(history[0].contentChangedRatio).toBe(0.5)
    })

    it('should track all TimeSeriesEntry fields', () => {
      metrics.recordSend('s1', 200, false)
      metrics.recordBufferedAmount(4096)
      metrics.recordBackpressureSkip()
      metrics.recordCapture('s1', true, 'filewatch')
      metrics.setConnectionCounts(2, 3)
      metrics.rotate()

      const entry = metrics.getHistory()[0]
      expect(entry.timestamp).toBeGreaterThan(0)
      expect(entry.messagesPerSec).toBeGreaterThan(0)
      expect(entry.bytesPerSec).toBeGreaterThan(0)
      expect(entry.bufferedAmountMax).toBe(4096)
      expect(entry.activeSessions).toBe(1)
      expect(entry.skippedByBackpressure).toBe(1)
      expect(entry.contentChangedRatio).toBe(1)
    })
  })

  // ========================================================================
  // getDangerLevel
  // ========================================================================

  describe('getDangerLevel', () => {
    it('should return safe with low traffic', () => {
      metrics.recordSend('s', 100, false)
      expect(metrics.getDangerLevel()).toBe('safe')
    })

    it('should return warn when messagesPerSec >= 30', () => {
      for (let i = 0; i < 300; i++) {
        metrics.recordSend('s', 100, false)
      }
      expect(metrics.getDangerLevel()).toBe('warn')
    })

    it('should return warn when bufferedAmountMax >= 128KB', () => {
      metrics.recordBufferedAmount(128 * 1024)
      expect(metrics.getDangerLevel()).toBe('warn')
    })

    it('should return critical when messagesPerSec >= 100', () => {
      for (let i = 0; i < 1000; i++) {
        metrics.recordSend('s', 100, false)
      }
      expect(metrics.getDangerLevel()).toBe('critical')
    })

    it('should return critical when bufferedAmountMax >= 512KB', () => {
      metrics.recordBufferedAmount(512 * 1024)
      expect(metrics.getDangerLevel()).toBe('critical')
    })

    it('should return critical when any backpressure skips', () => {
      metrics.recordBackpressureSkip()
      expect(metrics.getDangerLevel()).toBe('critical')
    })

    it('should prioritize critical over warn', () => {
      for (let i = 0; i < 300; i++) {
        metrics.recordSend('s', 100, false)
      }
      metrics.recordBackpressureSkip()
      expect(metrics.getDangerLevel()).toBe('critical')
    })
  })

  // ========================================================================
  // formatSummary
  // ========================================================================

  describe('formatSummary', () => {
    it('should return a formatted string with new fields', () => {
      metrics.recordSend('worker-a', 350, false)
      metrics.recordSend('worker-b', 450, true)
      metrics.recordBurstEntry()
      metrics.recordBufferedAmount(2048)
      metrics.recordCapture('worker-a', true, 'filewatch')
      metrics.recordCapture('worker-b', false, 'poll')

      const summary = metrics.formatSummary()

      expect(summary).toContain('msg/s')
      expect(summary).toContain('sessions')
      expect(summary).toContain('chg 50%')
      expect(summary).toContain('[safe]')
    })
  })

  // ========================================================================
  // Integration scenario
  // ========================================================================

  describe('realistic scenario', () => {
    it('should handle multi-session burst traffic over time', () => {
      for (let i = 0; i < 5; i++) {
        metrics.recordSend('session-a', 400, true)
        metrics.recordCapture('session-a', i === 0, 'filewatch') // first is changed
      }
      metrics.recordBurstEntry()

      vi.advanceTimersByTime(1000)
      metrics.recordSend('session-b', 300, false)
      metrics.recordCapture('session-b', true, 'poll')
      metrics.recordSend('session-c', 250, false)
      metrics.recordCapture('session-c', true, 'poll')
      metrics.recordSend('session-a', 350, false)
      metrics.recordCapture('session-a', false, 'filewatch')

      vi.advanceTimersByTime(4000)
      metrics.recordSend('session-b', 280, false)
      metrics.recordCapture('session-b', false, 'heartbeat')
      metrics.recordBufferedAmount(4096)

      const snap = metrics.snapshot()

      expect(snap.activeSessions).toBe(3)
      expect(snap.totalMessages).toBe(9)
      expect(snap.totalCaptures).toBe(9)
      expect(snap.contentChangedCount).toBe(3) // session-a first, session-b first, session-c
      expect(snap.contentChangedRatio).toBeCloseTo(0.33, 1)
      expect(snap.sourceBreakdown.filewatch).toBe(6)
      expect(snap.sourceBreakdown.poll).toBe(2)
      expect(snap.sourceBreakdown.heartbeat).toBe(1)
    })

    it('should handle window expiry with ongoing traffic', () => {
      metrics.recordSend('old', 100, false)
      metrics.recordCapture('old', true, 'poll')

      vi.advanceTimersByTime(6000)
      metrics.recordSend('mid', 200, false)

      vi.advanceTimersByTime(3000)
      metrics.recordSend('recent', 300, false)

      vi.advanceTimersByTime(2000)

      const snap = metrics.snapshot()
      expect(snap.totalMessages).toBe(2)
      expect(snap.perSession['old']).toBeUndefined()
    })
  })
})

// ============================================================================
// formatBytes helper
// ============================================================================

describe('formatBytes', () => {
  it('should format bytes', () => {
    expect(formatBytes(0)).toBe('0B')
    expect(formatBytes(512)).toBe('512B')
    expect(formatBytes(1023)).toBe('1023B')
  })

  it('should format kilobytes', () => {
    expect(formatBytes(1024)).toBe('1.0KB')
    expect(formatBytes(1536)).toBe('1.5KB')
    expect(formatBytes(10240)).toBe('10.0KB')
  })

  it('should format megabytes', () => {
    expect(formatBytes(1024 * 1024)).toBe('1.0MB')
    expect(formatBytes(1.5 * 1024 * 1024)).toBe('1.5MB')
  })
})
