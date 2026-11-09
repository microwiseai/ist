/**
 * ApprovalStrategy Interface
 *
 * DIP를 위한 추상화 - 다양한 approval 방식 지원
 */

import { PermissionRequest } from '../patterns.js';

/**
 * Bot (Tier B) decision.
 *
 * - approve   : bot judged the request safe
 * - reject    : bot judged the request unsafe (→ send rejection)
 * - escalate  : bot could not reach the target session / infra failure
 * - abstain   : bot deliberately declines to decide (ambiguous) → Tier H (human)
 *
 * NOTE: deterministic auto-approval no longer lives behind this interface.
 * It has been promoted to the Tier D gate (see @ist/smon-approval). This
 * interface now models the *bot* judgment tier (Tier B) exclusively.
 */
export type Decision = 'approve' | 'reject' | 'escalate' | 'abstain';

/**
 * Rich structured decision (WS4 Track2). The bot's extended response vocabulary
 * for multi-option prompts, layered ADDITIVELY on top of the legacy 4-verb
 * `Decision`. sbot owns this minimal type on purpose — sbot must NOT depend on
 * @ist/smon-* (dependency direction). The smon side (Track3, @ist/smon-approval)
 * bridges this onto @ist/smon-responder's `StructuredResponse`; the two grammars
 * are kept in sync by contract, not by shared code.
 *
 *   select         — choose a single option by 1-based index
 *   multiSelect    — choose several option indices
 *   text           — free-text answer
 *   selectThenText — choose an option then add free text
 *   approve/reject/escalate/abstain — the legacy verbs, carried through so a
 *                    consumer can read `structured` uniformly if it wants to.
 */
export type StructuredDecision =
  | { kind: 'select'; index: number }
  | { kind: 'multiSelect'; indices: number[] }
  | { kind: 'text'; text: string }
  | { kind: 'selectThenText'; index: number; text: string }
  | { kind: 'approve' }
  | { kind: 'reject' }
  | { kind: 'escalate' }
  | { kind: 'abstain' };

export interface ApprovalResult {
  decision: Decision;
  reason: string;
  riskLevel: 'safe' | 'moderate' | 'dangerous';
  /**
   * Additive (WS4 Track2): the rich structured decision when the bot used the
   * extended vocabulary. OPTIONAL — omitted for pre-Track2 code paths, so every
   * existing consumer that reads only `decision`/`reason`/`riskLevel` is
   * completely unaffected. `decision` always carries the legacy 4-verb
   * projection (rich select/multiSelect/text/selectThenText project to
   * `approve`), so the legacy path is byte-for-byte unchanged.
   */
  structured?: StructuredDecision;
  /**
   * true when the decision was dropped because the prompt it was for closed or
   * changed while the bot was judging (2.6.4). `decision` is then the
   * fail-safe 'escalate'; callers should discard the result rather than act
   * on the current screen.
   */
  discarded?: boolean;
}

export interface ApprovalContext {
  targetSession: string;
  content: string;  // 터미널 출력 (컨텍스트)
  request: PermissionRequest;
  projectPath?: string;
}

/**
 * ApprovalStrategy Interface (Tier B — Bot Judgment)
 *
 * 봇(LLM) 판단 전용 슬롯. deterministic 판단은 Tier D 게이트로 승격되어
 * 더 이상 이 인터페이스 뒤에 존재하지 않는다.
 *
 * 구현체:
 * - SessionStrategy: AI session 기반 판단 (CLI-agnostic)
 */
export interface ApprovalStrategy {
  /**
   * 전략 이름
   */
  readonly name: string;

  /**
   * Permission 요청에 대한 결정
   */
  decide(context: ApprovalContext): Promise<ApprovalResult>;

  /**
   * 리소스 정리 (optional)
   * 예: SessionStrategy가 생성한 approver session 종료
   */
  cleanup?(targetSession: string): void;
}

// Re-export for convenience
export { PermissionRequest } from '../patterns.js';
