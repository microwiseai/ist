import { describe, it, expectTypeOf } from 'vitest'
import type {
  Provider,
  RoomTokenSnapshot,
  TokenSnapshotPush,
  PushTokenRequest,
  RankingEntry,
  RoomRanking,
} from '../src/index.js'

describe('Provider — room-scoped closed union', () => {
  it('accepts exactly the four known providers', () => {
    expectTypeOf<Provider>().toEqualTypeOf<'claude' | 'codex' | 'gemini' | 'cursor'>()
  })

  it('is NOT widened to string (the upstream TokenProvider pitfall)', () => {
    expectTypeOf<Provider>().not.toEqualTypeOf<string>()
    expectTypeOf<string>().not.toMatchTypeOf<Provider>()
    // An arbitrary string must not be assignable to Provider.
    // @ts-expect-error 'anthropic' is not part of the closed set
    const bad: Provider = 'anthropic'
    void bad
  })
})

describe('<TDate> generic — wire string default vs server Date', () => {
  it('defaults the date field to string (wire form)', () => {
    expectTypeOf<RoomTokenSnapshot>().toEqualTypeOf<RoomTokenSnapshot<string>>()
    expectTypeOf<RoomTokenSnapshot['timestamp']>().toEqualTypeOf<string>()
  })

  it('instantiates the date field as Date when parameterized <Date>', () => {
    expectTypeOf<RoomTokenSnapshot<Date>['timestamp']>().toEqualTypeOf<Date>()
    expectTypeOf<RoomRanking<Date>['computedAt']>().toEqualTypeOf<Date>()
  })
})

describe('TokenSnapshotPush — Omit<RoomTokenSnapshot, "userId">', () => {
  it('drops exactly the userId field, preserving the rest and TDate', () => {
    expectTypeOf<TokenSnapshotPush>().toEqualTypeOf<Omit<RoomTokenSnapshot, 'userId'>>()
    // userId is gone…
    expectTypeOf<TokenSnapshotPush>().not.toHaveProperty('userId')
    // …but the payload fields remain, with the TDate still threaded through.
    expectTypeOf<TokenSnapshotPush>().toHaveProperty('provider')
    expectTypeOf<TokenSnapshotPush<Date>['timestamp']>().toEqualTypeOf<Date>()
  })

  it('rides inside PushTokenRequest with userId on the envelope', () => {
    expectTypeOf<PushTokenRequest['snapshots']>().toEqualTypeOf<TokenSnapshotPush[]>()
    expectTypeOf<PushTokenRequest>().toHaveProperty('userId')
  })
})

describe('RankingEntry — intentionally non-generic (no date field)', () => {
  it('has no TDate parameter to thread', () => {
    expectTypeOf<RankingEntry>().toHaveProperty('rank')
    expectTypeOf<RankingEntry>().not.toHaveProperty('computedAt')
  })
})
