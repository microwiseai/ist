/**
 * @ist/detector-interface
 *
 * Server protocol and interface definitions for detection system.
 *
 * This package provides:
 * - WebSocket message types (agent↔server, server↔client)
 * - Server interfaces for implementation
 * - Protocol constants
 *
 * @example
 * ```typescript
 * import {
 *   // Protocol types
 *   AgentCaptureMessage,
 *   ServerStatusMessage,
 *   UISubscribeMessage,
 *
 *   // Server interfaces
 *   IDetectionServer,
 *   ISessionManager,
 *
 *   // Constants
 *   DEFAULT_SERVER_PORT
 * } from '@ist/detector-interface'
 * ```
 */

// Protocol exports
export {
  // Constants
  DEFAULT_SERVER_PORT,
  DEFAULT_POLL_INTERVAL_MS,
  SESSION_TIMEOUT_MS,
  WS_BUFFER_THRESHOLD,

  // Core types
  type CliType,
  type ClientRole,
  type TokenUsageInfo,
  type SessionStatus,
  type SessionInfo,
  type SessionInfoLegacy,
  type CaptureData,

  // Agent → Server messages
  type AgentRegisterMessage,
  type AgentCaptureMessage,
  type AgentDetectMessage,
  type AgentUnregisterMessage,
  type AgentPingMessage,
  type AgentToServerMessage,

  // Server → Agent messages
  type ServerRegisteredMessage,
  type ServerStatusMessage,
  type ServerResultMessage,
  type ServerPongMessage,
  type ServerErrorMessage,
  type ServerStatsMessage,
  type ServerToAgentMessage,

  // UI → Server messages
  type UIRegisterMessage,
  type UISubscribeMessage,
  type UIUnsubscribeMessage,
  type UIPingMessage,
  type UIToServerMessage,

  // Server → UI messages
  type ServerUIRegisteredMessage,
  type ServerStatusUpdatedMessage,
  type ServerClaudeStatusUpdatedMessage,
  type ServerInitMessage,
  type ServerSessionsMessage,
  type ServerSessionCreatedMessage,
  type ServerSessionDeletedMessage,
  type ServerToUIMessage,

  // Combined types
  type ClientToServerMessage,
  type ServerToClientMessage
} from './protocol.js'

// Server interface exports
export {
  // Configuration
  type DetectionServerConfig,

  // Session management
  type ManagedSession,
  type ISessionManager,

  // Message handling
  type MessageContext,
  type IMessageHandler,

  // Detection
  type IStatusDetector,
  type IDetectorFactory,

  // Broadcasting
  type IBroadcaster,

  // Server
  type IDetectionServer,
  type ServerStats,

  // Client info (server-side)
  type BaseClientInfo,
  type AgentClientInfo,
  type UIClientInfo,
  type LegacyUIClientInfo,
  type UnregisteredClientInfo,
  type ClientInfo
} from './server.js'
