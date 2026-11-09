/**
 * Detection Client Types
 *
 * Client-specific types. Protocol messages are imported from @ist/detector-interface.
 */

import type { PrimaryStatus, HealthState, TokenUsage } from '@ist/detection-types'

// ============================================================================
// Client Configuration
// ============================================================================

export interface DetectionClientConfig {
  /** Detection server WebSocket URL (default: from @ist/connection-config) */
  serverUrl?: string
  /** User ID for session isolation (required for receiving status updates) */
  userId?: string
  /**
   * IST JWT used to authenticate as a READ "reader" so the monitor-server WS
   * reader-gate (REQUIRE_WS_AUTH / MONITOR_ISOLATION) promotes this connection
   * and pushes session data. When omitted, the token is auto-resolved from
   * @ist/connection-config getToken() (env IST_SESSION_TOKEN -> ~/.ist/credentials.json
   * -> legacy). If still absent, the client behaves exactly as before (no auth).
   */
  token?: string
  /** Auto-reconnect on disconnect (default: true) */
  autoReconnect?: boolean
  /** Reconnect interval in ms (default: 3000) */
  reconnectIntervalMs?: number
  /** Max reconnect attempts (default: 10) */
  maxReconnectAttempts?: number
  /** Ping interval in ms for heartbeat (default: 30000) */
  pingIntervalMs?: number
  /** Pong timeout in ms - reconnect if no response (default: 10000) */
  pongTimeoutMs?: number
}

// ============================================================================
// Session Status (Client View)
// ============================================================================

export interface SessionStatus {
  primary: PrimaryStatus
  health?: HealthState
  /** Terminal tail content (optional, for debugging/display) */
  tailContent?: string
}

// ============================================================================
// Subscribe Options
// ============================================================================

export interface SubscribeOptions {
  /** Include terminal tail content in status updates (default: false) */
  includeTailContent?: boolean
}

// ============================================================================
// Handler Types
// ============================================================================

export type StatusHandler = (status: SessionStatus) => void
export type StatusAllHandler = (sessionId: string, status: SessionStatus) => void
export type ConnectionHandler = () => void
export type ErrorHandler = (error: Error) => void
