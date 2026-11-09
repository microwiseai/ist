import type { Provider, TokenSnapshotPush } from '@ist/room-types'

/** Re-export canonical provider type (via @ist/room-types ← @ist/token-reader-types). */
export type { Provider }

/**
 * Token snapshot to push to server — the @ist/room-types SSOT push form
 * (`Omit<RoomTokenSnapshot,'userId'>`). The agent works with real Date
 * timestamps in-process, so it instantiates with <Date>; these serialize to
 * ISO strings over the wire. The derived `totalTokens` must always be computed
 * via totalTokenCount() from @ist/token-stats-core.
 */
export type TokenSnapshot = TokenSnapshotPush<Date>

export interface AgentConfig {
  serverUrl: string
  scanInterval: number
  userId: string
  providers: Provider[]
  /** Shared secret sent as the X-Agent-Key header to authenticate with the server. */
  apiKey: string
}
