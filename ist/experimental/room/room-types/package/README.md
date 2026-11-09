# @ist/room-types

Shared **REST wire contracts (Axis A)** for the room token stack — the single
source of truth (SSOT) consumed by `@ist/room-token-server`,
`@ist/room-token-agent`, and `@ist/room-service`.

This package is **types only**: it emits `.d.ts` declarations plus empty `.js`
stubs. There is no runtime code.

## Exports

All exports are types, re-exported from the package root (`@ist/room-types`).

From `./common` — layer-agnostic scalars/enums:

| Export       | Meaning                                                    |
| ------------ | ---------------------------------------------------------- |
| `Provider`   | Room-scoped **closed** union: `'claude' \| 'codex' \| 'gemini' \| 'cursor'` |
| `MemberRole` | `'owner' \| 'member'`                                      |
| `Visibility` | `'public' \| 'public-blur' \| 'private'`                   |

From `./wire` — REST wire contracts (all generic over `TDate`):

| Export              | Notes                                                      |
| ------------------- | ---------------------------------------------------------- |
| `RoomTokenSnapshot` | Per-user token usage snapshot                              |
| `TokenSnapshotPush` | `Omit<RoomTokenSnapshot, 'userId'>` — push payload form    |
| `Room`              | Room metadata                                              |
| `Member`            | Room membership                                            |
| `RankingEntry`      | Single ranking row (no date field — **not** generic)       |
| `RoomRanking`       | Ranking response                                           |
| `PushTokenRequest`  | Push request envelope (`userId` + `snapshots[]`)           |

## The `<TDate>` generic

Date-bearing contracts are generic over their date representation:

```ts
interface RoomTokenSnapshot<TDate = string> { /* … timestamp: TDate … */ }
```

The default `string` is the **wire form** (JSON serializes `Date` → ISO string):

```ts
import type { RoomTokenSnapshot, RoomRanking } from '@ist/room-types'

// Producer (room-token-server) works with real Dates internally:
type ServerSnapshot = RoomTokenSnapshot<Date>

// Consumer (room-service) reads ISO strings off the wire — the default:
type ClientSnapshot = RoomTokenSnapshot // === RoomTokenSnapshot<string>
```

The same generic shapes stay reusable if a future domain layer wants a
different instant type (e.g. `<Timestamp>`); they are intentionally **not**
narrowed to a wire-only assumption.

## Scope boundary (Axis A vs Axis B)

This package is the single home for the **wire** contracts. A future, additive
domain layer (Axis B: Firestore `Room`/`RoomMember`/`RoomRankingEntry`) plus
its mappers are expected to land as **sibling modules** (`domain.ts`,
`mappers.ts`) and be re-exported here — **not** by mutating `wire.ts`.

## Scripts

```bash
npm run build      # tsc → dist/
npm run typecheck  # tsc --noEmit
npm test           # vitest (type-level contract tests)
npm run lint       # eslint src
```

## License

SSPL-1.0
