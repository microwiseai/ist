/**
 * Represents a conversation turn (user message + assistant response)
 */
export interface Turn {
  /** Turn number (1-indexed) */
  number: number
  /** User's message content */
  userMessage: string
  /** Assistant's response content */
  assistantMessage: string
  /** Timestamp of the user message */
  timestamp: string
  /** Whether this turn is currently in progress (streaming) */
  isLive?: boolean
}

/**
 * Options for getTurns function
 */
export interface GetTurnsOptions {
  /** Start turn number (1-indexed, inclusive) */
  from?: number
  /** End turn number (1-indexed, inclusive) */
  to?: number
  /** Get last N turns */
  last?: number
}

/**
 * Raw message from JSONL file
 */
export interface RawMessage {
  type: 'user' | 'assistant' | 'file-history-snapshot' | string
  uuid?: string
  parentUuid?: string | null
  timestamp?: string
  message?: {
    role: 'user' | 'assistant'
    content: string | ContentBlock[]
  }
}

/**
 * Content block in assistant message
 */
export interface ContentBlock {
  type: 'text' | 'thinking' | 'tool_use' | 'tool_result' | string
  text?: string
  thinking?: string
  name?: string
  input?: unknown
}

/**
 * Metadata from ~/.ist/logs/{name}/metadata.json
 */
export interface SessionMetadata {
  name: string
  started_at: string
  claude_session_id: string
  log_files: LogFile[]
  profile_name?: string
}

export interface LogFile {
  file: string
  started_at: string
  claude_session_id: string
}
