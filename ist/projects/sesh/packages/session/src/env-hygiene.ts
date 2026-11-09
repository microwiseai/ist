/**
 * env-hygiene.ts — thin hygiene-deny for `isesh start --env-var KEY=VAL` (mechanism A).
 *
 * NOT a security boundary. Phase 5a analysis concluded the old xsesh allowlist/blocklist gate was
 * security theater: the real trust boundary is the ist auth layer (server-side token verify), and
 * reserved-name injection risk is channel-agnostic (env / credentials file / cold-start all reach
 * the same reader). See REPORT-phase5a-{design,classification}.md.
 *
 * What remains is a MINIMAL hygiene deny with two jobs only:
 *   1. self-foot prevention — refuse names ist itself owns/sets, so a user cannot silently shadow
 *      IST_CLI_TYPE / CHOOK_* and confuse their own session tooling.
 *   2. intent clarity — refuse obviously secret-bearing names (`*_TOKEN/_SECRET/_KEY`, JWT_SECRET)
 *      so `--env-var` reads as "vendor flags", not "credential plumbing".
 *
 * Everything else PASSES (no allowlist, no prefix widening, no --allow-prefix). Values get a small
 * injection guard because create-time `-e` flows through a shell in TmuxBackend (unquoted token).
 */

export type EnvDecision = 'allow' | 'deny'

export type EnvDenyReason =
  | 'invalid-key'
  | 'invalid-value'
  | 'reserved-name'

export interface EnvVerdict {
  key: string
  decision: EnvDecision
  /** Present only when decision === 'deny'. */
  reason?: EnvDenyReason
  /** Human-readable detail for the stderr report. */
  detail?: string
}

/** Reserved prefixes ist owns (self-foot guard). Case-insensitive. */
export const RESERVED_PREFIXES = ['IST_', 'CHOOK_'] as const
/** Reserved exact names (secret / ist-owned). Case-insensitive. */
export const RESERVED_EXACT = ['JWT_SECRET'] as const
/** Secret-bearing suffixes (intent clarity). Case-insensitive. */
export const RESERVED_SUFFIXES = ['_TOKEN', '_SECRET', '_KEY'] as const

// POSIX-ish env var name: letter/underscore then letters/digits/underscores.
const VALID_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
// create-time `-e KEY=VAL` is emitted into an UNQUOTED shell token by TmuxBackend.createSession,
// so a value must be a single shell-safe token. Reject control chars + shell metacharacters +
// whitespace (a space would split the tmux arg). Vendor experimental-flag values are simple tokens
// (1, true, 0, on…), so this does not hinder real use; multi-word values are unsupported for now.
// eslint-disable-next-line no-control-regex
const UNSAFE_VALUE = /[\s"'`$;&|<>()\\{}*?!#~\x00-\x1f]/

function isReserved(key: string): boolean {
  const upper = key.toUpperCase()
  if (RESERVED_EXACT.some((e) => e.toUpperCase() === upper)) return true
  if (RESERVED_PREFIXES.some((p) => upper.startsWith(p.toUpperCase()))) return true
  if (RESERVED_SUFFIXES.some((s) => upper.endsWith(s.toUpperCase()))) return true
  return false
}

/** Evaluate one KEY=VALUE pair. Order: key validity → value safety → reserved-name. */
export function evaluateEnvVar(key: string, value: string): EnvVerdict {
  if (!VALID_KEY.test(key)) {
    return { key, decision: 'deny', reason: 'invalid-key', detail: 'not a valid POSIX env name' }
  }
  if (UNSAFE_VALUE.test(value)) {
    return {
      key,
      decision: 'deny',
      reason: 'invalid-value',
      detail: 'value has whitespace/shell metachar (create-time -e must be a single safe token)',
    }
  }
  if (isReserved(key)) {
    return {
      key,
      decision: 'deny',
      reason: 'reserved-name',
      detail: 'reserved ist/secret name — not injectable via --env-var',
    }
  }
  return { key, decision: 'allow' }
}

/**
 * Filter a candidate map. Returns the accepted subset + all verdicts so the caller can report
 * every drop (no silent caps).
 */
export function filterEnvVars(entries: Record<string, string>): {
  accepted: Record<string, string>
  verdicts: EnvVerdict[]
} {
  const accepted: Record<string, string> = {}
  const verdicts: EnvVerdict[] = []
  for (const [key, value] of Object.entries(entries)) {
    const v = evaluateEnvVar(key, value)
    verdicts.push(v)
    if (v.decision === 'allow') accepted[key] = value
  }
  return { accepted, verdicts }
}

/**
 * Parse `KEY=VAL` CLI tokens into a candidate map. Later duplicates win (last-one-wins). A token
 * with no `=` or an empty key is collected into `errors` (reported, never silently dropped).
 */
export function parseEnvPairs(tokens: string[]): {
  pairs: Record<string, string>
  errors: string[]
} {
  const pairs: Record<string, string> = {}
  const errors: string[] = []
  for (const tok of tokens) {
    const eq = tok.indexOf('=')
    if (eq <= 0) {
      errors.push(tok)
      continue
    }
    pairs[tok.slice(0, eq)] = tok.slice(eq + 1)
  }
  return { pairs, errors }
}
