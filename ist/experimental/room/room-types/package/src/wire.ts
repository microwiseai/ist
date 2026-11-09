/**
 * REST wire contracts for the room token stack (Axis A).
 *
 * Single source of truth shared by:
 *   - @ist/room-token-server  (HTTP API producer — instantiates date as Date internally)
 *   - @ist/room-token-agent   (push producer)
 *   - @ist/room-service        (REST client consumer — date arrives as ISO string)
 *
 * Date representation is abstracted behind `TDate` (default `string`, the wire form).
 * The server instantiates these with `<Date>`; over JSON, Date serializes to ISO
 * string, which the client reads as `<string>` (the default). The same generic
 * shapes remain reusable should a future domain layer want `<Timestamp>` — these
 * are intentionally NOT narrowed to a wire-only assumption.
 *
 * NOTE: This module is the single home for the wire contracts. A future additive
 * domain layer (Axis B: Firestore Room/RoomMember/RoomRankingEntry) plus its
 * mappers are expected to land as SIBLING modules (e.g. `domain.ts`, `mappers.ts`)
 * — not by mutating this file. Do not add Axis B types here.
 */

import type { Provider, MemberRole, Visibility } from './common.js'

export interface RoomTokenSnapshot<TDate = string> {
  userId: string
  provider: Provider
  timestamp: TDate
  inputTokens: number
  outputTokens: number
  cacheCreationInputTokens: number
  cacheReadInputTokens: number
  /** Derived value — always compute via totalTokenCount() from @ist/token-stats-core. */
  totalTokens: number
  estimatedCostUSD: number
}

/** Push payload form — `userId` rides on the request envelope, not each snapshot. */
export type TokenSnapshotPush<TDate = string> = Omit<RoomTokenSnapshot<TDate>, 'userId'>

export interface Room<TDate = string> {
  id: string
  name: string
  ownerId: string
  inviteCode: string
  createdAt: TDate
}

export interface Member<TDate = string> {
  id: string
  roomId: string
  userId: string
  displayName: string
  role: MemberRole
  visibility: Visibility
  joinedAt: TDate
}

export interface RankingEntry {
  userId: string
  displayName: string
  totalTokens: number
  estimatedCostUSD: number
  rank: number
  visibility: Visibility
}

export interface RoomRanking<TDate = string> {
  roomId: string
  provider: Provider
  entries: RankingEntry[]
  computedAt: TDate
}

// ── API request envelopes (wire) ──

export interface PushTokenRequest<TDate = string> {
  userId: string
  snapshots: TokenSnapshotPush<TDate>[]
}
