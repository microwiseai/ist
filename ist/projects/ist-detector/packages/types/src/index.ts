/**
 * @ist/detection-types
 *
 * Type definitions for session detection system.
 * Extracted from @ist/monitor-types for independent usage.
 */

// ============================================================================
// Status Types
// ============================================================================

/** Primary status of an AI session */
export type PrimaryStatus = 'idle' | 'active' | 'waiting' | 'stuck' | 'dead'

/** Health state of session */
export type HealthState = 'ALIVE' | 'STUCK' | 'RECOVERED' | 'DEAD'

// ============================================================================
// CLI Types  (목록 SSOT — ADR-008 D3, ISSUE-003 3단계)
// ============================================================================

/**
 * 실제 detector가 존재하는 CLI 타입(= 디스패치/검증 대상). 'unknown' 제외.
 * 이 배열이 "유효 CLI 목록"의 단일 출처(SSOT)다 — agent help/whitelist 등이 이걸 참조.
 */
export const REAL_CLI_TYPES = ['claude', 'cursor', 'codex', 'gemini'] as const

/** 모든 CLI 타입 = 실제 4종 + 'unknown'(미결정/미해석, 정상·일시적). */
export const ALL_CLI_TYPES = [...REAL_CLI_TYPES, 'unknown'] as const

/** Supported CLI types (배열에서 파생 — 영구 동기화). */
export type CliType = (typeof ALL_CLI_TYPES)[number]

/** 실제 detector-backed CLI 타입('unknown' 제외). */
export type RealCliType = (typeof REAL_CLI_TYPES)[number]

/** 값이 알려진 CliType('unknown' 포함)인지 좁히는 타입 가드. */
export function isCliType(value: unknown): value is CliType {
  return typeof value === 'string' && (ALL_CLI_TYPES as readonly string[]).includes(value)
}

/** 값이 실제 detector-backed CLI 타입('unknown' 제외)인지 좁히는 타입 가드. */
export function isRealCliType(value: unknown): value is RealCliType {
  return typeof value === 'string' && (REAL_CLI_TYPES as readonly string[]).includes(value)
}

/**
 * raw cliType 문자열 정규화: trim + 소문자 + 검증.
 * 유효하면 CliType 반환, 아니면 null(호출자가 fail-loud/defer 결정).
 */
export function normalizeCliType(raw: string): CliType | null {
  const v = raw.trim().toLowerCase()
  return isCliType(v) ? v : null
}

// ============================================================================
// Token Types
// ============================================================================

/** Token usage information */
export interface TokenUsage {
  sessionId?: string
  inputTokens: number
  outputTokens: number
  cacheCreationTokens: number
  cacheReadTokens: number
  totalTokens: number
  estimatedCostUSD: number
  model?: string
  messageCount?: number
  lastUpdated?: string | Date
}

// ============================================================================
// Detection Types
// ============================================================================

/** Detection reason (for debugging) */
export interface DetectionReason {
  primary?: string
  health?: string
}

/** Full session status from detector */
export interface DetectionResult {
  cliType: string
  primary: PrimaryStatus
  health: HealthState
  timestamp: string
  unchangedCount: number
  reason?: DetectionReason
  tailContent?: string
  userInputDetected?: boolean
  userInputTimestamp?: string
  isReady: boolean
  isProcessing: boolean
  isIdle: boolean
}

// ============================================================================
// Server Session Types
// ============================================================================

/** Server session format (WebSocket) */
export interface ServerSession {
  name: string
  claudeStatus: {
    primary: PrimaryStatus
    health: HealthState
  } | null
  cliType?: CliType
  tokenUsage?: TokenUsage
  claudeSessionId?: string
  profile?: string
  lastStatusChange?: number
  userId?: string
}

// ============================================================================
// Pattern Provider Interface (DIP)
// ============================================================================

/** Status pattern definition */
export interface StatusPattern {
  name: string
  pattern: RegExp
  description: string
}

/** Interface for status pattern providers */
export interface IStatusPatternProvider {
  readonly cliType: string
  isThinking(content: string): boolean
  /**
   * Tool-running indicator. Optional: Claude detection moved to the
   * DONE-indicator model and no longer implements this. Other CLIs may.
   */
  isToolRunning?(content: string): boolean
  isHookRunning(content: string): boolean
  isStopped(content: string): boolean
  hasPermissionPrompt(content: string): boolean
  hasQuestionPrompt(content: string): boolean
  getPatterns(): StatusPattern[]
}

// ============================================================================
// Event Types
// ============================================================================

/** Status change event */
export interface StatusChangeEvent {
  sessionName: string
  previousStatus: DetectionResult | null
  currentStatus: DetectionResult
  timestamp: number
}

/** Status change listener callback */
export type StatusChangeListener = (event: StatusChangeEvent) => void
