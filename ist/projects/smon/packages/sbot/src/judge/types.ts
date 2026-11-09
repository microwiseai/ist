/**
 * Judge (bot) input/output schema — passbook design v2 §3A/§3B.3/§9.1.
 *
 * CLI-neutral by construction: the judge receives the WHOLE prompt window as
 * text and answers with what to type (or a cancel + natural-language reply).
 * No code here parses a CLI's option layout or hard-codes key values.
 *
 * sbot owns these types on purpose (sbot must not depend on @ist/smon-*); the
 * smon side builds a JudgeRequest and consumes a JudgeOutput by contract.
 */

/** Passbook judgment handed to the bot. `none` = no entry applied. */
export type GateEffect = 'pass' | 'hold' | 'block' | 'none';

/** The passbook entry that produced the effect (opaque beyond these fields). */
export interface GateEntryRef {
  id: string;
  /** Human-readable match, e.g. `cmd:skit prompt` / `re:^npm test\b`. */
  match?: string;
  scope?: string;
  note?: string;
}

export interface GateSegment {
  text: string;
  effect: GateEffect;
  entry?: string | null;
}

export interface JudgeGate {
  effect: GateEffect;
  entry: GateEntryRef | null;
  reason: string;
  segments?: GateSegment[];
}

/** Who is asking — the waiting session's identity. */
export interface JudgeIdentity {
  name: string;
  profile?: string;
  manager?: string;
  cli?: string;
}

/** Prompt window (§3B.1-2) — produced by smon-approval `extractWindow`. */
export interface JudgeWindow {
  /** Whole prompt window text (start-trimmed to the limit; the end is always kept). */
  text: string;
  lines?: number;
  omittedLines?: number;
  method?: 'diff' | 'tail';
  /** Window signature (sha256, normalized). Computed from `text` when absent. */
  hash?: string;
  /** Ledger snapshot path of the full, untrimmed window. */
  snap?: string;
}

export type JudgeMode = 'input' | 'cancel-reply' | 'escalate';

export interface JudgeRequest {
  /** Pending id (`pd_<8hex>`), carried through every message/reply. */
  pending: string;
  session: JudgeIdentity;
  window: JudgeWindow;
  gate: JudgeGate;
  /** Fixed principles; defaults to JUDGE_PRINCIPLES. Extra lines are appended. */
  principles?: string[];
  /** Allowed answer modes; defaults to all three. */
  respond?: JudgeMode[];
}

/**
 * Judge output.
 *  - input        [A] type exactly `text` (enter: also press Enter; judge decides).
 *  - cancel-reply [B] cancel the prompt, then send `reply` as natural language
 *                 (`once`: also issue a one-use pass for an approve+retry reply, §3A.4).
 *  - escalate     hand to manager/owner with `why`.
 */
export type JudgeOutput =
  | { mode: 'input'; text: string; enter: boolean }
  | { mode: 'cancel-reply'; reply: string; once?: boolean }
  | { mode: 'escalate'; why: string };

/** How a JudgeOutput was obtained (for ledger/telemetry). */
export interface JudgeResult {
  pending: string;
  output: JudgeOutput;
  source: 'llm' | 'cache' | 'guard';
  /** Model tier used (absent for cache/guard). */
  tier?: JudgeTier;
  /** Window signature the answer is keyed on. */
  signature: string;
  /** Raw decision line from the bot, when one was parsed. */
  raw?: string;
  elapsedMs: number;
  /**
   * true when the prompt being judged closed or changed before the answer
   * arrived: the output is a fail-safe escalate and must be discarded (2.6.4).
   */
  discarded?: boolean;
}

/** `confirm` = small/fast model for confirming a passbook pass; `judge` = everything else. */
export type JudgeTier = 'confirm' | 'judge';

/**
 * Model selection, CLI-neutral: which approver profile/CLI to run and which env
 * vars to inject (e.g. `{ ANTHROPIC_MODEL: "claude-haiku-…" }`). sbot does not
 * interpret the model name itself.
 */
export interface JudgeModelSpec {
  profile?: string;
  cli?: string;
  env?: Record<string, string>;
  /** Free label for logs (e.g. "haiku"). */
  label?: string;
}

/** Why an `ask` ended without an answer (no time limit exists, 2.6.4). */
export interface JudgeAskAborted {
  aborted: 'approver-gone' | 'prompt-changed' | 'approver-dialog';
  /** For 'approver-dialog': the full escalation reason (which dialog, what to do). */
  detail?: string;
}

export interface JudgeAskOptions {
  nonce: string;
  tier: JudgeTier;
  model: JudgeModelSpec;
  /**
   * Polled while waiting: false once the prompt being judged closed or
   * changed — the wait ends and the answer is discarded. Absent → only the
   * answer or a vanished approver session end the wait.
   */
  stillPending?: () => boolean | Promise<boolean>;
}

/**
 * The LLM transport. Given the formatted request message, return the bot's raw
 * pane/reply text (anything containing the `[SBOT_DECISION] <nonce> …` line),
 * `{ aborted }` when the approver session vanished or the prompt changed, or
 * null on failure. There is no time limit. Tests inject a fake with fixed replies.
 */
export interface JudgeLLM {
  ask(message: string, opts: JudgeAskOptions): Promise<string | null | JudgeAskAborted>;
}
