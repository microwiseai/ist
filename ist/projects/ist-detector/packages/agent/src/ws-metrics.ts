/**
 * WS Metrics - WebSocket traffic measurement for detection agent
 *
 * Collects send throughput, message sizes, backpressure events, burst
 * frequency, content change ratios, capture source breakdown, and send
 * interval distribution over a sliding window. Maintains a time-series
 * history ring buffer for trend analysis.
 *
 * Used by MultiSessionAgent for 30-second periodic log summaries,
 * by `detector-debug ws-load` for one-shot reports, and for throttle
 * strategy design.
 */

// ============================================================================
// Types
// ============================================================================

export interface MessageSample {
  sessionId: string
  sizeBytes: number
  timestamp: number
  inBurst: boolean
}

export type CaptureSource = 'filewatch' | 'poll' | 'heartbeat'

export interface CaptureSample {
  sessionId: string
  contentChanged: boolean
  source: CaptureSource
  timestamp: number
}

export interface PerSessionStats {
  messages: number
  messagesPerSec: number
  bytes: number
  avgSize: number
}

export interface SourceBreakdown {
  filewatch: number
  poll: number
  heartbeat: number
}

export interface WsSnapshot {
  /** Sliding window duration (ms) */
  windowMs: number
  /** Window start timestamp */
  windowStart: number

  // -- Throughput --
  totalMessages: number
  messagesPerSec: number
  totalBytes: number
  bytesPerSec: number

  // -- Message size --
  msgSizeAvg: number
  msgSizeMax: number
  msgSizeP95: number

  // -- Sessions --
  activeSessions: number
  perSession: Record<string, PerSessionStats>

  // -- Burst --
  burstCount: number
  burstMessagesRatio: number

  // -- Backpressure --
  bufferedAmountMax: number
  bufferedAmountAvg: number
  skippedByBackpressure: number
  retryCount: number

  // -- Connections --
  openConnections: number
  totalConnections: number

  // -- Content change ratio --
  totalCaptures: number
  contentChangedCount: number
  contentChangedRatio: number

  // -- Source breakdown --
  sourceBreakdown: SourceBreakdown

  // -- Send interval distribution --
  sendIntervalAvg: number
  sendIntervalMin: number
  sendIntervalP10: number
}

export interface TimeSeriesEntry {
  timestamp: number
  messagesPerSec: number
  bytesPerSec: number
  bufferedAmountMax: number
  activeSessions: number
  skippedByBackpressure: number
  contentChangedRatio: number
}

export type DangerLevel = 'safe' | 'warn' | 'critical'

export interface WsMetricsConfig {
  /** Sliding window size in ms (default 30_000) */
  windowMs?: number
  /** Max message samples kept in ring buffer (default 10_000) */
  maxSamples?: number
  /** Max capture samples kept in ring buffer (default 10_000) */
  maxCaptureSamples?: number
  /** Max time-series history entries (default 60 = 30min at 30s intervals) */
  maxHistoryEntries?: number
}

// ============================================================================
// Implementation
// ============================================================================

export class WsMetrics {
  private readonly windowMs: number
  private readonly maxSamples: number
  private readonly maxCaptureSamples: number
  private readonly maxHistoryEntries: number

  // Ring buffer for message samples
  private samples: MessageSample[] = []
  private writeIndex = 0
  private sampleCount = 0

  // Ring buffer for capture samples
  private captureSamples: CaptureSample[] = []
  private captureWriteIndex = 0
  private captureSampleCount = 0

  // Send interval tracking (per-session last send timestamp)
  private lastSendTimestamps = new Map<string, number>()
  private sendIntervals: number[] = []

  // Counters (within current window, reset on rotate)
  private burstEntries = 0
  private backpressureSkips = 0
  private retries = 0

  // Buffered amount tracking (within current window)
  private bufferedAmounts: number[] = []

  // Connection counts (set externally before snapshot)
  private _openConnections = 0
  private _totalConnections = 0

  // Time-series history ring buffer
  private history: TimeSeriesEntry[] = []
  private historyWriteIndex = 0
  private historyCount = 0

  constructor(config: WsMetricsConfig = {}) {
    this.windowMs = config.windowMs ?? 30_000
    this.maxSamples = config.maxSamples ?? 10_000
    this.maxCaptureSamples = config.maxCaptureSamples ?? 10_000
    this.maxHistoryEntries = config.maxHistoryEntries ?? 60
    this.samples = new Array<MessageSample>(this.maxSamples)
    this.captureSamples = new Array<CaptureSample>(this.maxCaptureSamples)
    this.history = new Array<TimeSeriesEntry>(this.maxHistoryEntries)
  }

  // ==========================================================================
  // Recording methods (called from MultiSessionAgent hot path)
  // ==========================================================================

  /** Record a successful message send */
  recordSend(sessionId: string, sizeBytes: number, inBurst: boolean): void {
    const now = Date.now()
    const sample: MessageSample = {
      sessionId,
      sizeBytes,
      timestamp: now,
      inBurst,
    }

    this.samples[this.writeIndex] = sample
    this.writeIndex = (this.writeIndex + 1) % this.maxSamples
    if (this.sampleCount < this.maxSamples) this.sampleCount++

    // Track send interval per session
    const lastTs = this.lastSendTimestamps.get(sessionId)
    if (lastTs !== undefined) {
      const interval = now - lastTs
      this.sendIntervals.push(interval)
      // Cap to prevent unbounded growth
      if (this.sendIntervals.length > 2000) {
        this.sendIntervals = this.sendIntervals.slice(-1000)
      }
    }
    this.lastSendTimestamps.set(sessionId, now)
  }

  /** Record a capture event (every tmux capture, whether sent or not) */
  recordCapture(sessionId: string, contentChanged: boolean, source: CaptureSource): void {
    const sample: CaptureSample = {
      sessionId,
      contentChanged,
      source,
      timestamp: Date.now(),
    }

    this.captureSamples[this.captureWriteIndex] = sample
    this.captureWriteIndex = (this.captureWriteIndex + 1) % this.maxCaptureSamples
    if (this.captureSampleCount < this.maxCaptureSamples) this.captureSampleCount++
  }

  /** Record a burst entry (content changed, new burst window started) */
  recordBurstEntry(): void {
    this.burstEntries++
  }

  /** Record a backpressure skip (bufferedAmount exceeded threshold) */
  recordBackpressureSkip(): void {
    this.backpressureSkips++
  }

  /** Record a send retry attempt */
  recordRetry(): void {
    this.retries++
  }

  /** Record current bufferedAmount from a WebSocket connection */
  recordBufferedAmount(amount: number): void {
    this.bufferedAmounts.push(amount)
    // Cap to prevent unbounded growth between rotations
    if (this.bufferedAmounts.length > 1000) {
      this.bufferedAmounts = this.bufferedAmounts.slice(-500)
    }
  }

  /** Update connection counts (call before snapshot) */
  setConnectionCounts(open: number, total: number): void {
    this._openConnections = open
    this._totalConnections = total
  }

  // ==========================================================================
  // Query methods
  // ==========================================================================

  /** Compute snapshot of the current sliding window */
  snapshot(): WsSnapshot {
    const now = Date.now()
    const windowStart = now - this.windowMs

    // Collect samples within window
    const windowSamples = this.getSamplesInWindow(windowStart)
    const windowCaptures = this.getCapturesInWindow(windowStart)
    const windowIntervals = this.getIntervalsInWindow()

    const totalMessages = windowSamples.length
    const windowSec = this.windowMs / 1000
    const messagesPerSec = totalMessages / windowSec

    // Bytes
    let totalBytes = 0
    let msgSizeMax = 0
    const sizes: number[] = []
    const burstMessages = { count: 0 }

    // Per-session accumulators
    const sessionMap = new Map<string, { messages: number; bytes: number }>()

    for (const s of windowSamples) {
      totalBytes += s.sizeBytes
      sizes.push(s.sizeBytes)
      if (s.sizeBytes > msgSizeMax) msgSizeMax = s.sizeBytes
      if (s.inBurst) burstMessages.count++

      const acc = sessionMap.get(s.sessionId)
      if (acc) {
        acc.messages++
        acc.bytes += s.sizeBytes
      } else {
        sessionMap.set(s.sessionId, { messages: 1, bytes: s.sizeBytes })
      }
    }

    const msgSizeAvg = totalMessages > 0 ? Math.round(totalBytes / totalMessages) : 0
    const msgSizeP95 = totalMessages > 0 ? percentile(sizes, 0.95) : 0

    // Per-session stats
    const perSession: Record<string, PerSessionStats> = {}
    for (const [id, acc] of sessionMap) {
      perSession[id] = {
        messages: acc.messages,
        messagesPerSec: acc.messages / windowSec,
        bytes: acc.bytes,
        avgSize: Math.round(acc.bytes / acc.messages),
      }
    }

    // Buffered amounts
    const bufferedAmountMax = this.bufferedAmounts.length > 0
      ? Math.max(...this.bufferedAmounts)
      : 0
    const bufferedAmountAvg = this.bufferedAmounts.length > 0
      ? Math.round(this.bufferedAmounts.reduce((a, b) => a + b, 0) / this.bufferedAmounts.length)
      : 0

    // Burst ratio
    const burstMessagesRatio = totalMessages > 0
      ? burstMessages.count / totalMessages
      : 0

    // Content change ratio
    const totalCaptures = windowCaptures.length
    const contentChangedCount = windowCaptures.filter(c => c.contentChanged).length
    const contentChangedRatio = totalCaptures > 0
      ? contentChangedCount / totalCaptures
      : 0

    // Source breakdown
    const sourceBreakdown: SourceBreakdown = { filewatch: 0, poll: 0, heartbeat: 0 }
    for (const c of windowCaptures) {
      sourceBreakdown[c.source]++
    }

    // Send interval distribution
    const sendIntervalAvg = windowIntervals.length > 0
      ? Math.round(windowIntervals.reduce((a, b) => a + b, 0) / windowIntervals.length)
      : 0
    const sendIntervalMin = windowIntervals.length > 0
      ? Math.min(...windowIntervals)
      : 0
    const sendIntervalP10 = windowIntervals.length > 0
      ? percentile(windowIntervals, 0.10)
      : 0

    return {
      windowMs: this.windowMs,
      windowStart,
      totalMessages,
      messagesPerSec: round2(messagesPerSec),
      totalBytes,
      bytesPerSec: round2(totalBytes / windowSec),
      msgSizeAvg,
      msgSizeMax,
      msgSizeP95,
      activeSessions: sessionMap.size,
      perSession,
      burstCount: this.burstEntries,
      burstMessagesRatio: round2(burstMessagesRatio),
      bufferedAmountMax,
      bufferedAmountAvg,
      skippedByBackpressure: this.backpressureSkips,
      retryCount: this.retries,
      openConnections: this._openConnections,
      totalConnections: this._totalConnections,
      totalCaptures,
      contentChangedCount,
      contentChangedRatio: round2(contentChangedRatio),
      sourceBreakdown,
      sendIntervalAvg,
      sendIntervalMin,
      sendIntervalP10,
    }
  }

  /** Determine danger level from current metrics */
  getDangerLevel(): DangerLevel {
    const snap = this.snapshot()

    // Critical: high throughput OR high buffer OR actual skips
    if (
      snap.messagesPerSec >= 100 ||
      snap.bufferedAmountMax >= 512 * 1024 ||
      snap.skippedByBackpressure > 0
    ) {
      return 'critical'
    }

    // Warn: elevated throughput OR elevated buffer
    if (
      snap.messagesPerSec >= 30 ||
      snap.bufferedAmountMax >= 128 * 1024
    ) {
      return 'warn'
    }

    return 'safe'
  }

  /**
   * Rotate: clear counters for the next window.
   * Samples are kept in the ring buffer and filtered by timestamp,
   * so only counters need explicit reset.
   * Automatically pushes current snapshot to history before resetting.
   */
  rotate(): void {
    // Push to history before clearing
    this.pushHistory()

    this.burstEntries = 0
    this.backpressureSkips = 0
    this.retries = 0
    this.bufferedAmounts = []
    this.sendIntervals = []
  }

  // ==========================================================================
  // Time-series history
  // ==========================================================================

  /** Push current snapshot summary into history ring buffer */
  private pushHistory(): void {
    const snap = this.snapshot()
    const entry: TimeSeriesEntry = {
      timestamp: Date.now(),
      messagesPerSec: snap.messagesPerSec,
      bytesPerSec: snap.bytesPerSec,
      bufferedAmountMax: snap.bufferedAmountMax,
      activeSessions: snap.activeSessions,
      skippedByBackpressure: snap.skippedByBackpressure,
      contentChangedRatio: snap.contentChangedRatio,
    }

    this.history[this.historyWriteIndex] = entry
    this.historyWriteIndex = (this.historyWriteIndex + 1) % this.maxHistoryEntries
    if (this.historyCount < this.maxHistoryEntries) this.historyCount++
  }

  /** Get time-series history entries, oldest first */
  getHistory(): TimeSeriesEntry[] {
    const result: TimeSeriesEntry[] = []
    const len = Math.min(this.historyCount, this.maxHistoryEntries)

    if (len === 0) return result

    // If buffer hasn't wrapped, entries are 0..len-1
    // If wrapped, oldest is at historyWriteIndex, newest at historyWriteIndex-1
    const start = this.historyCount < this.maxHistoryEntries ? 0 : this.historyWriteIndex
    for (let i = 0; i < len; i++) {
      const idx = (start + i) % this.maxHistoryEntries
      const entry = this.history[idx]
      if (entry) result.push(entry)
    }

    return result
  }

  // ==========================================================================
  // Formatting
  // ==========================================================================

  /** Format a one-line summary string for logging */
  formatSummary(): string {
    const s = this.snapshot()
    const danger = this.getDangerLevel()
    const changedPct = Math.round(s.contentChangedRatio * 100)
    return (
      `${s.messagesPerSec} msg/s, ` +
      `${s.activeSessions} sessions, ` +
      `avg ${s.msgSizeAvg}B, ` +
      `max ${s.msgSizeMax}B, ` +
      `buf ${formatBytes(s.bufferedAmountMax)}, ` +
      `burst ${Math.round(s.burstMessagesRatio * 100)}% (${s.burstCount}), ` +
      `chg ${changedPct}%, ` +
      `bp-skip ${s.skippedByBackpressure}, ` +
      `retry ${s.retryCount} ` +
      `[${danger}]`
    )
  }

  // ==========================================================================
  // Internals
  // ==========================================================================

  /** Retrieve all message samples whose timestamp >= windowStart */
  private getSamplesInWindow(windowStart: number): MessageSample[] {
    const result: MessageSample[] = []
    const len = Math.min(this.sampleCount, this.maxSamples)

    for (let i = 0; i < len; i++) {
      const sample = this.samples[i]
      if (sample && sample.timestamp >= windowStart) {
        result.push(sample)
      }
    }

    return result
  }

  /** Retrieve all capture samples whose timestamp >= windowStart */
  private getCapturesInWindow(windowStart: number): CaptureSample[] {
    const result: CaptureSample[] = []
    const len = Math.min(this.captureSampleCount, this.maxCaptureSamples)

    for (let i = 0; i < len; i++) {
      const sample = this.captureSamples[i]
      if (sample && sample.timestamp >= windowStart) {
        result.push(sample)
      }
    }

    return result
  }

  /** Get all send intervals recorded in current window */
  private getIntervalsInWindow(): number[] {
    // sendIntervals are cleared on rotate(), so all are within current window
    return this.sendIntervals
  }
}

// ============================================================================
// Helpers
// ============================================================================

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const arr = values.slice().sort((a, b) => a - b)
  const idx = Math.ceil(p * arr.length) - 1
  return arr[Math.max(0, idx)]
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

export { formatBytes }
