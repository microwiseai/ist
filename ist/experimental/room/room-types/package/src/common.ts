/**
 * Shared scalar/enum primitives for the room token stack.
 *
 * These are layer-agnostic: reused by the wire contracts (this scope) and,
 * in the future, by an additive domain layer (Axis B) without coupling the
 * two. Keep primitives here so neither `wire` nor a future `domain` module
 * has to import from the other.
 */

/**
 * Provider — room-scoped CLOSED set.
 *
 * Intentionally NOT a re-export of @ist/token-reader-types' `TokenProvider`,
 * whose `... | string` member widens the union back to `string` and erases
 * literal narrowing/autocomplete. Within the room stack we only ever rank the
 * known providers, so we pin a closed union here. Keep this list in sync with
 * the upstream literals — but do NOT re-introduce the `| string` widening, and
 * do NOT modify @ist/token-reader-types to accommodate this (room-scoped only).
 */
export type Provider = 'claude' | 'codex' | 'gemini' | 'cursor'

export type MemberRole = 'owner' | 'member'

export type Visibility = 'public' | 'public-blur' | 'private'
