/**
 * Token usage types for Claude Code JSONL parsing
 */

/**
 * Raw usage data from Claude API response
 */
export interface RawUsage {
  input_tokens: number
  output_tokens: number
  cache_creation_input_tokens?: number
  cache_read_input_tokens?: number
  cache_creation?: {
    ephemeral_5m_input_tokens?: number
    ephemeral_1h_input_tokens?: number
  }
  service_tier?: string
}

/**
 * Raw message structure in JSONL
 */
export interface RawMessage {
  model?: string
  id?: string
  type?: string
  role?: string
  content?: unknown
  usage?: RawUsage
  stop_reason?: string | null
}

/**
 * Raw JSONL line structure
 */
export interface RawJsonlLine {
  type: string
  sessionId?: string
  timestamp?: string
  message?: RawMessage
  parentUuid?: string
  uuid?: string
  requestId?: string
  cwd?: string
  version?: string
  slug?: string
}

/**
 * Aggregated token usage for a session
 */
export interface TokenUsage {
  sessionId: string
  inputTokens: number
  outputTokens: number
  cacheCreationTokens: number
  cacheReadTokens: number
  totalTokens: number
  estimatedCostUSD: number
  model: string
  messageCount: number
  lastUpdated: Date
}

/**
 * Session info with file metadata
 */
export interface SessionFileInfo {
  sessionId: string
  filePath: string
  projectPath: string
  lastModified: Date
  fileSize: number
}

/**
 * Model pricing per 1M tokens (in USD)
 */
export interface ModelPricing {
  inputPer1M: number
  outputPer1M: number
  cacheCreationPer1M: number
  cacheReadPer1M: number
}

/**
 * Default pricing for Claude models
 */
export const MODEL_PRICING: Record<string, ModelPricing> = {
  // Claude 4.5 Opus
  'claude-opus-4-5-20251101': {
    inputPer1M: 15,
    outputPer1M: 75,
    cacheCreationPer1M: 18.75,
    cacheReadPer1M: 1.5,
  },
  // Claude 4 Sonnet
  'claude-sonnet-4-20250514': {
    inputPer1M: 3,
    outputPer1M: 15,
    cacheCreationPer1M: 3.75,
    cacheReadPer1M: 0.3,
  },
  // Claude 3.5 Sonnet
  'claude-3-5-sonnet-20241022': {
    inputPer1M: 3,
    outputPer1M: 15,
    cacheCreationPer1M: 3.75,
    cacheReadPer1M: 0.3,
  },
  // Default fallback (Sonnet pricing)
  'default': {
    inputPer1M: 3,
    outputPer1M: 15,
    cacheCreationPer1M: 3.75,
    cacheReadPer1M: 0.3,
  },
}

/**
 * Get pricing for a model (with fallback to default)
 */
export function getModelPricing(model: string): ModelPricing {
  // Try exact match first
  if (MODEL_PRICING[model]) {
    return MODEL_PRICING[model]
  }

  // Try prefix matching
  if (model.includes('opus')) {
    return MODEL_PRICING['claude-opus-4-5-20251101']
  }
  if (model.includes('sonnet')) {
    return MODEL_PRICING['claude-sonnet-4-20250514']
  }

  return MODEL_PRICING['default']
}
