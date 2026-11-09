/**
 * @ist/basic-messenger - Type definitions
 */

/** Session info after resolution */
export interface ResolvedSession {
  /** Logical name (e.g., "worker") */
  name: string
  /** Actual tmux session ID (e.g., "ist--worker") */
  tmuxSession: string
}

/** Send options */
export interface SendOptions {
  /** Submit with Enter (default: true) */
  submit?: boolean
  /** Post-paste delay in ms (default: 100) */
  postPasteDelay?: number
  /** Explicit event-log classification (`kind`); otherwise a `tag` is derived from a leading '[..]' */
  kind?: string
}

/** Send result */
export interface SendResult {
  success: boolean
  error?: string
}

/** Resolver options */
export interface ResolverOptions {
  /** Known tmux session prefixes (e.g., ["ist--", "logsession-"]) */
  prefixes?: string[]
  /** Registry file path (optional, for persistent mapping) */
  registryPath?: string
}

