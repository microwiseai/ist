/**
 * @ist/room-types
 *
 * Shared contract types for the room token stack.
 *
 * Current scope (Axis A): REST wire contracts — see `./wire`.
 * Shared scalars/enums live in `./common`.
 *
 * Future (additive, not in this scope): an Axis B domain layer (Firestore
 * Room/RoomMember/RoomRankingEntry) and its mappers may be added as sibling
 * modules and re-exported here, without changing the existing wire surface.
 */

export type { Provider, MemberRole, Visibility } from './common.js'

export type {
  RoomTokenSnapshot,
  TokenSnapshotPush,
  Room,
  Member,
  RankingEntry,
  RoomRanking,
  PushTokenRequest,
} from './wire.js'
