/**
 * @ist/detector-client
 *
 * SDK for programmatically querying and subscribing to session status.
 *
 * @example
 * ```typescript
 * import { DetectionClient } from '@ist/detector-client'
 *
 * const client = new DetectionClient({ serverUrl: 'ws://localhost:3100' })
 *
 * await client.connect()
 *
 * // Subscribe to all sessions
 * client.onStatusAll((sessionId, status) => {
 *   console.log(`${sessionId}: ${status.primary}`)
 * })
 *
 * // Subscribe to specific session
 * const unsubscribe = client.onStatus('my-session', (status) => {
 *   console.log(`Status: ${status.primary}`)
 * })
 *
 * // Cleanup
 * unsubscribe()
 * client.disconnect()
 * ```
 */

export { DetectionClient } from './client.js'

export type {
  DetectionClientConfig,
  SessionStatus,
  StatusHandler,
  StatusAllHandler,
  ConnectionHandler,
  ErrorHandler,
  SubscribeOptions
} from './types.js'

// Re-export protocol types from interface for convenience
export type {
  SessionInfo,
  SessionInfoLegacy,
  UIRegisterMessage,
  UISubscribeMessage,
  ServerToUIMessage
} from '@ist/detector-interface'
