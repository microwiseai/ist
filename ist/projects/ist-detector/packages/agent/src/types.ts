/**
 * Detection Agent Types
 *
 * Re-exports from @ist/detection-types and defines agent-specific types.
 */

// Re-export core types
export type {
  CliType,
  PrimaryStatus,
  HealthState,
  TokenUsage
} from '@ist/detection-types'

// ============================================================================
// Protocol Types (inline definitions for independence)
// ============================================================================

export interface SessionStatus {
  primary: 'idle' | 'active' | 'waiting' | 'stuck' | 'dead'
  health: 'ALIVE' | 'STUCK' | 'RECOVERED' | 'DEAD'
  reason?: { primary: string }
}

export interface TokenUsageInfo {
  inputTokens: number
  outputTokens: number
  cacheCreationTokens: number
  cacheReadTokens: number
  totalTokens: number
  estimatedCostUSD: number
  messageCount: number
}

// Agent -> Server messages
export interface RegisterMessage {
  type: 'register'
  role: 'agent'
  sessionId: string
  cliType: string
  machineId?: string
  claudeSessionId?: string
  userId?: string
  profile?: string
}

export interface CaptureMessage {
  type: 'capture'
  sessionId: string
  data: { tailContent: string; ansiContent?: string; timestamp: string }
  tokenUsage?: TokenUsageInfo
}

export interface UnregisterMessage {
  type: 'unregister'
  sessionId: string
}

export interface DetectionRequest {
  type: 'detect'
  sessionId: string
  cliType: string
  data: { tailContent: string; ansiContent?: string; timestamp: string }
}

// Server -> Agent messages
export interface RegisteredMessage {
  type: 'registered'
  role: 'agent'
  sessionId: string
}

export interface StatusMessage {
  type: 'status'
  sessionId: string
  status: SessionStatus
  processingTimeMs: number
}

export interface ErrorMessage {
  type: 'error'
  code: string
  message: string
}

export type ServerMessage =
  | RegisteredMessage
  | StatusMessage
  | ErrorMessage
  | { type: 'pong' }
  | { type: 'stats' }
  | { type: 'result'; status: SessionStatus; processingTimeMs: number }

// ============================================================================
// Agent Configuration
// ============================================================================

export interface AgentConfig {
  serverUrl: string
  sessionName: string
  cliType: string
  machineId?: string
  claudeSessionId?: string
  userId?: string
  profile?: string
  pollIntervalMs: number
  tailLines: number
  useLegacyProtocol?: boolean
  enableTokenTracking?: boolean
  statsServerUrl?: string
  onStatus?: (status: SessionStatus) => void
  onError?: (error: Error) => void
  onConnect?: () => void
  onDisconnect?: () => void
  onRegistered?: () => void
}

// ============================================================================
// Capture Result
// ============================================================================

export interface CaptureResult {
  content: string
  lineCount: number
  capturedAt: Date
}

// ============================================================================
// HTTP API Types (Agent ↔ Server)
// ============================================================================

export interface CaptureRequest {
  sessionId: string
  data: { tailContent: string; ansiContent?: string; timestamp: string }
  userId?: string
  machineId?: string
  tokenUsage?: TokenUsageInfo
}

export interface CaptureResponse {
  status: {
    primary: 'idle' | 'active' | 'waiting' | 'stuck' | 'dead'
    health: 'ALIVE' | 'STUCK' | 'RECOVERED' | 'DEAD'
    reason?: { primary?: string }
  } | null
  processingTimeMs: number
}

export interface RegisterRequest {
  sessionId: string
  cliType: string
  machineId?: string
  userId?: string
  claudeSessionId?: string
  profile?: string
  /**
   * Manager (parent) session name for cascade-default detection, read locally from
   * ~/.ist/state/sessions/<name>.json `.manager`. Pure relationship fact — the
   * server (not the agent) uses it to resolve cascade defaults.
   */
  manager?: string
  /**
   * Pre-resolved session role (e.g. 'worker' | 'manager') for this session,
   * resolved host-side from the leaf profile's `sessionRole` frontmatter via
   * @ist/session-classifier. The browser cannot read ~/.ist/profiles, so the
   * agent (which can) stamps this so the dashboard can classify custom profiles.
   * Absent when the profile declares no role (no name-based fallback).
   */
  sessionRole?: string
  /** @ist/detector-agent package.json version. Absent ⇒ pre-reporting (legacy) agent. */
  agentVersion?: string
  /** Installed IST snapshot version (~/.config/ist-snapshot/current.json), when known. */
  snapshotVersion?: string
  /** Installed IST snapshot name (e.g. '@ist/beta'), when known. */
  snapshotName?: string
}

export interface RegisterResponse {
  ok: boolean
  sessionId: string
}

export interface UnregisterRequest {
  sessionId: string
}

export interface UnregisterResponse {
  ok: boolean
}
