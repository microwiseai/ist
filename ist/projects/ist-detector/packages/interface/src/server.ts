/**
 * @ist/detector-interface - Server Interfaces
 *
 * Interfaces that detection servers must implement.
 */

import type {
  CliType,
  SessionStatus,
  SessionInfo,
  CaptureData,
  TokenUsageInfo,
  AgentToServerMessage,
  UIToServerMessage,
  ServerToAgentMessage,
  ServerToUIMessage
} from './protocol.js'

// ============================================================================
// Server Configuration
// ============================================================================

/** Server configuration options */
export interface DetectionServerConfig {
  /** WebSocket server port (default: 3100) */
  port?: number
  /** Enable debug logging (default: false) */
  debug?: boolean
  /** Session timeout in ms (default: 60000) */
  sessionTimeoutMs?: number
  /** Cleanup interval in ms (default: 30000) */
  cleanupIntervalMs?: number
}

// ============================================================================
// Session Management Interface
// ============================================================================

/** Session state managed by server */
export interface ManagedSession {
  sessionId: string
  cliType: CliType
  machineId?: string
  userId?: string
  profile?: string
  profileInherits?: string
  status: SessionStatus
  lastUpdate: Date
  agentConnected: boolean
  tokenUsage?: TokenUsageInfo
  startedAt: Date
}

/** Interface for session management */
export interface ISessionManager {
  /** Get all sessions */
  getSessions(): Map<string, ManagedSession>

  /** Get session by ID */
  getSession(sessionId: string): ManagedSession | undefined

  /** Create or update session */
  upsertSession(sessionId: string, data: Partial<ManagedSession>): ManagedSession

  /** Remove session */
  removeSession(sessionId: string): boolean

  /** Get session list (for broadcasting) */
  getSessionList(machineId?: string): SessionInfo[]

  /** Cleanup stale sessions */
  cleanupStaleSessions(): string[]
}

// ============================================================================
// Message Handler Interface
// ============================================================================

/** Context for message handling */
export interface MessageContext {
  /** Client identifier (WebSocket instance or ID) */
  clientId: string
  /** Client role if registered */
  role?: 'agent' | 'ui' | 'legacy-ui'
  /** Machine ID if provided */
  machineId?: string
  /** Session ID for agents */
  sessionId?: string
}

/** Interface for message handling */
export interface IMessageHandler {
  /** Handle agent message */
  handleAgentMessage(
    ctx: MessageContext,
    message: AgentToServerMessage
  ): Promise<ServerToAgentMessage | null>

  /** Handle UI client message */
  handleUIMessage(
    ctx: MessageContext,
    message: UIToServerMessage
  ): Promise<ServerToUIMessage | null>
}

// ============================================================================
// Detection Interface
// ============================================================================

/** Interface for status detection */
export interface IStatusDetector {
  /** Detect status from capture data */
  detect(data: CaptureData, cliType?: CliType): SessionStatus

  /** Reset detector state */
  reset(): void
}

/** Factory for creating detectors */
export interface IDetectorFactory {
  /** Create detector for CLI type */
  createDetector(cliType: CliType): IStatusDetector
}

// ============================================================================
// Broadcast Interface
// ============================================================================

/** Interface for broadcasting messages */
export interface IBroadcaster {
  /** Broadcast to all UI clients */
  broadcastToUI(message: ServerToUIMessage): void

  /** Broadcast to UI clients subscribed to session */
  broadcastToSubscribed(sessionId: string, message: ServerToUIMessage): void

  /** Broadcast to specific machine's UI clients */
  broadcastToMachine(machineId: string, message: ServerToUIMessage): void

  /** Send to specific client */
  sendToClient(clientId: string, message: ServerToAgentMessage | ServerToUIMessage): boolean
}

// ============================================================================
// Server Interface
// ============================================================================

/** Main detection server interface */
export interface IDetectionServer {
  /** Server configuration */
  readonly config: DetectionServerConfig

  /** Session manager */
  readonly sessions: ISessionManager

  /** Message handler */
  readonly handler: IMessageHandler

  /** Broadcaster */
  readonly broadcaster: IBroadcaster

  /** Start the server */
  start(): Promise<void>

  /** Stop the server */
  stop(): Promise<void>

  /** Get server stats */
  getStats(): ServerStats
}

/** Server statistics */
export interface ServerStats {
  /** Number of connected agents */
  agentCount: number
  /** Number of connected UI clients */
  uiClientCount: number
  /** Number of active sessions */
  sessionCount: number
  /** Active session IDs */
  sessionIds: string[]
  /** Server uptime in milliseconds */
  uptimeMs: number
}

// ============================================================================
// Client Info Types (Server-side)
// ============================================================================

/** Base client info */
export interface BaseClientInfo {
  connectedAt: Date
  lastActivity: Date
}

/** Agent client info */
export interface AgentClientInfo extends BaseClientInfo {
  role: 'agent'
  sessionId: string
  sessionIds: Set<string>
  cliType: CliType
  machineId?: string
  userId?: string
  profile?: string
  profileInherits?: string
  captureCount: number
}

/** UI client info */
export interface UIClientInfo extends BaseClientInfo {
  role: 'ui'
  machineId?: string
  subscribedSessions: Set<string>
}

/** Legacy UI client info */
export interface LegacyUIClientInfo extends BaseClientInfo {
  role: 'legacy-ui'
  machineId?: string
}

/** Unregistered client info */
export interface UnregisteredClientInfo extends BaseClientInfo {
  role: undefined
}

/** All client info types */
export type ClientInfo =
  | AgentClientInfo
  | UIClientInfo
  | LegacyUIClientInfo
  | UnregisteredClientInfo
