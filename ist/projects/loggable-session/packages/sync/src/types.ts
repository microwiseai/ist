/**
 * Result of syncing tail output with logged content
 */
export interface SyncResult {
  /** Content found after the last logged response */
  newContent: string
  /** Whether a match was found */
  matched: boolean
  /** The anchor text used for matching (from last assistant message) */
  anchorText: string | null
  /** Position where match was found in tail output (-1 if not found) */
  matchPosition: number
  /** Total tail output length */
  tailLength: number
}

/**
 * Options for sync operation
 */
export interface SyncOptions {
  /** Number of tail lines to fetch (default: 100) */
  tailLines?: number
  /** Minimum anchor text length to use for matching (default: 30) */
  minAnchorLength?: number
  /** Maximum anchor text length (default: 200) */
  maxAnchorLength?: number
}
