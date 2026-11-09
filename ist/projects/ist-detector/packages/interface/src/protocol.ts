/**
 * @ist/detector-interface - Protocol Definitions
 *
 * WebSocket message types for agent↔server↔client communication.
 */

import type {
  PrimaryStatus,
  HealthState,
  TokenUsage
} from '@ist/detection-types'

// =====================================================================
// Protocol Constants
// =====================================================================

/** Default WebSocket server port */
export const DEFAULT_SERVER_PORT = 3100

/** Default agent poll interval in milliseconds */
export const DEFAULT_POLL_INTERVAL_MS = 200

/** Session timeout in milliseconds (for stale session cleanup) */
export const SESSION_TIMEOUT_MS = 300000  // 5 minutes

/** WebSocket buffer threshold for backpressure */
export const WS_BUFFER_THRESHOLD = 64 * 1024

/** Supported CLI types */
export type CliType = 'claude' | 'cursor' | 'codex' | 'gemini' | 'unknown'

/** Client roles in the protocol */
export type ClientRole = 'agent' | 'ui' | 'legacy-ui'

// =====================================================================
// Token Usage Info (Wire Format)
// =====================================================================

/** Token usage information sent over wire */
export interface TokenUsageInfo {
  inputTokens: number
  outputTokens: number
  cacheCreationTokens: number
  cacheReadTokens: number
  totalTokens: number
  /** @deprecated Use estimatedCostUSD instead */
  costUSD?: number
  estimatedCostUSD: number
  messageCount?: number
}

// =====================================================================
// Session Status (Wire Format)
// =====================================================================

/** Session status sent over wire */
export interface SessionStatus {
  primary: PrimaryStatus
  health: HealthState
  reason?: { primary?: string }
}

/** Session info for listing */
export interface SessionInfo {
  name: string
  cliType: CliType
  status: PrimaryStatus
  health: HealthState
  tokenUsage?: TokenUsage
  profile?: string
  profileInherits?: string
  userId?: string
  state?: Record<string, unknown>
  lastStatusChange?: number
  /** Terminal tail content (optional, for debugging/display) */
  tailContent?: string
}

/** Session info with claude status format (legacy compatibility) */
export interface SessionInfoLegacy {
  name: string
  claudeStatus: {
    primary: PrimaryStatus
    health: HealthState
  } | null
  cliType?: CliType
  tokenUsage?: TokenUsage
  profile?: string
  profileInherits?: string
  /** Timestamp of last status change */
  lastStatusChange?: number
  /** Terminal tail content (optional, for debugging/display) */
  tailContent?: string
  /** Associated user ID (for filtering) */
  userId?: string
  /** Session state from state file */
  state?: Record<string, unknown>
  /** Claude session ID */
  claudeSessionId?: string
}

// =====================================================================
// Capture Data
// =====================================================================

/** Terminal capture data */
export interface CaptureData {
  /** Stripped terminal content (no ANSI codes) */
  tailContent: string
  /** Raw ANSI content (optional) */
  ansiContent?: string
  /** Capture timestamp */
  timestamp: string
}

// =====================================================================
// Agent → Server Messages
// =====================================================================

/** Agent registration message */
export interface AgentRegisterMessage {
  type: 'register'
  role: 'agent'
  sessionId: string
  cliType: CliType | string
  machineId?: string
  claudeSessionId?: string
  userId?: string
  profile?: string

  profileInherits?: string

  state?: Record<string, unknown>
}

/** Agent capture message (new protocol) */
export interface AgentCaptureMessage {
  type: 'capture'
  sessionId: string
  data: CaptureData
  tokenUsage?: TokenUsageInfo
}

/** Agent detection request (legacy protocol) */
export interface AgentDetectMessage {
  type: 'detect'
  sessionId: string
  cliType: CliType | string
  data: CaptureData
}

/** Agent unregister message */
export interface AgentUnregisterMessage {
  type: 'unregister'
  sessionId: string
}

/** Agent ping message */
export interface AgentPingMessage {
  type: 'ping'
  timestamp: string
}

/** All agent → server message types */
export type AgentToServerMessage =
  | AgentRegisterMessage
  | AgentCaptureMessage
  | AgentDetectMessage
  | AgentUnregisterMessage
  | AgentPingMessage

// =====================================================================
// Server → Agent Messages
// =====================================================================

/** Server registration acknowledgment */
export interface ServerRegisteredMessage {
  type: 'registered'
  role: 'agent'
  sessionId: string
}

/** Server status update (new protocol) */
export interface ServerStatusMessage {
  type: 'status'
  sessionId: string
  status: SessionStatus
  processingTimeMs: number
}

/** Server detection result (legacy protocol) */
export interface ServerResultMessage {
  type: 'result'
  status: SessionStatus
  processingTimeMs: number
}

/** Server pong message */
export interface ServerPongMessage {
  type: 'pong'
  timestamp?: string
}

/** Server error message */
export interface ServerErrorMessage {
  type: 'error'
  code: string
  message: string
}

/** Server stats message */
export interface ServerStatsMessage {
  type: 'stats'
  agents: number
  uiClients: number
  sessions: string[]
  uptime: number
}

/** All server → agent message types */
export type ServerToAgentMessage =
  | ServerRegisteredMessage
  | ServerStatusMessage
  | ServerResultMessage
  | ServerPongMessage
  | ServerErrorMessage
  | ServerStatsMessage

// =====================================================================
// UI Client → Server Messages
// =====================================================================

/** UI client registration message */
export interface UIRegisterMessage {
  type: 'register'
  role: 'ui'
  machineId?: string
}

/** UI client subscribe message */
export interface UISubscribeMessage {
  type: 'subscribe'
  sessionId?: string
  sessionIds?: string[]
}

/** UI client unsubscribe message */
export interface UIUnsubscribeMessage {
  type: 'unsubscribe'
  sessionId?: string
}

/** UI client ping message */
export interface UIPingMessage {
  type: 'ping'
  timestamp?: string
}

/** All UI client → server message types */
export type UIToServerMessage =
  | UIRegisterMessage
  | UISubscribeMessage
  | UIUnsubscribeMessage
  | UIPingMessage

// =====================================================================
// Server → UI Client Messages
// =====================================================================

/** Server UI registration acknowledgment */
export interface ServerUIRegisteredMessage {
  type: 'registered'
  role: 'ui'
}

/** Server status update (new protocol) */
export interface ServerStatusUpdatedMessage {
  type: 'status_updated'
  session: SessionInfo
}

/** Server status update (legacy protocol) */
export interface ServerClaudeStatusUpdatedMessage {
  type: 'claude_status_updated'
  session: SessionInfoLegacy
}

/** Server init message (all sessions) */
export interface ServerInitMessage {
  type: 'init'
  sessions: SessionInfoLegacy[]
}

/** Server sessions list message */
export interface ServerSessionsMessage {
  type: 'sessions'
  sessions: SessionInfo[]
}

/** Server session created message */
export interface ServerSessionCreatedMessage {
  type: 'session_created'
  session: SessionInfoLegacy
}

/** Server session deleted message */
export interface ServerSessionDeletedMessage {
  type: 'session_deleted'
  name: string
}

/** All server → UI client message types */
export type ServerToUIMessage =
  | ServerUIRegisteredMessage
  | ServerStatusUpdatedMessage
  | ServerClaudeStatusUpdatedMessage
  | ServerInitMessage
  | ServerSessionsMessage
  | ServerSessionCreatedMessage
  | ServerSessionDeletedMessage
  | ServerPongMessage
  | ServerErrorMessage

// =====================================================================
// Combined Message Types
// =====================================================================

/** All client → server messages (agent + UI) */
export type ClientToServerMessage = AgentToServerMessage | UIToServerMessage

/** All server → client messages */
export type ServerToClientMessage = ServerToAgentMessage | ServerToUIMessage
