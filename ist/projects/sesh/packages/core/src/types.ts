/**
 * @ist/sesh-core - Type definitions
 * Core types shared across the @ist/sesh ecosystem
 */

/** Session configuration stored in ~/.ist/sesh/configs/<name>.json */
export interface SessionConfig {
  name: string;
  profile?: string;
  workspace?: string;
  cli?: CliType;
  variables?: Record<string, unknown>;
  archived?: boolean;
  archivedAt?: string;
}

/**
 * isesh set 으로 직접 설정 가능한 top-level 필드 (그 외 key는 variables로 저장).
 * SessionConfig 와 동기 유지할 런타임 SSOT — 쓰기(setSessionField)/help 텍스트가 이 목록을 공유한다.
 */
export const SETTABLE_CONFIG_FIELDS = ['profile', 'workspace', 'cli'] as const;
export type SettableConfigField = typeof SETTABLE_CONFIG_FIELDS[number];

/** Prompt scope for prompt management */
export type PromptScope = 'session' | 'profile' | 'global';

/** Prompt configuration */
export interface PromptConfig {
  name: string;
  content: string;
  description?: string;
  when?: string;
  tags?: string[];
}

/** CLI type for session */
export type CliType = 'claude' | 'cursor' | 'codex' | 'gemini';

/** Result type for operations - success case */
export interface ResultOk<T> {
  success: true;
  data: T;
}

/** Result type for operations - error case */
export interface ResultErr<E = string> {
  success: false;
  error: E;
}

/** Result type for operations */
export type Result<T, E = string> = ResultOk<T> | ResultErr<E>;
