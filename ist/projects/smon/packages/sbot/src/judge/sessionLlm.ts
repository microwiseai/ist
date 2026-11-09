/**
 * JudgeLLM over an isesh approver session (one session per model tier), so the
 * `confirm` tier can run a smaller model. CLI-neutral: the model is selected by
 * the spec's profile/cli/env (`isesh start --env-var K=V`), never interpreted here.
 * All side effects are injected (tests use fakes; no real tmux/LLM).
 */
import type { JudgeLLM, JudgeModelSpec, JudgeTier } from './types.js';
import { parseJudgeAnswer } from './answer.js';
import { approverWorkspace, approverBlocker, approverBlockedReason } from '../approverScreen.js';

export interface SessionJudgeDeps {
  exists(session: string): Promise<boolean> | boolean;
  start(session: string, args: string[]): Promise<boolean> | boolean;
  send(session: string, message: string): Promise<boolean> | boolean;
  capture(session: string): Promise<string | null> | string | null;
  clear?(session: string): void;
  sleep(ms: number): Promise<void>;
}

export interface SessionJudgeOptions {
  /** Session name prefix; tier is appended (`sbot-judge-confirm`). */
  prefix?: string;
  /** @deprecated ignored since 2.6.5 — judge sessions start in approverWorkspace(). */
  workspace?: string;
  pollMs?: number;
  startupMs?: number;
}

/** `isesh start` args for a tier session. */
export function startArgs(session: string, spec: JudgeModelSpec, workspace: string): string[] {
  const args = ['start', session, '-p', spec.profile || 'sbot', '-w', workspace, '-d'];
  if (spec.cli) args.push('--cli', spec.cli);
  for (const [k, v] of Object.entries(spec.env ?? {})) args.push('--env-var', `${k}=${v}`);
  return args;
}

export function createSessionJudgeLLM(deps: SessionJudgeDeps, opts: SessionJudgeOptions = {}): JudgeLLM {
  const prefix = opts.prefix ?? 'sbot-judge';
  const pollMs = opts.pollMs ?? 1000;
  const startupMs = opts.startupMs ?? 10000;
  const workspace = approverWorkspace();

  async function ensure(session: string, spec: JudgeModelSpec): Promise<boolean> {
    if (await deps.exists(session)) return true;
    if (!(await deps.start(session, startArgs(session, spec, workspace)))) return false;
    await deps.sleep(startupMs);
    return true;
  }

  return {
    // No time limit (owner decision 2026-10-10): the wait ends on the nonce
    // answer, a vanished approver session, or a closed/changed prompt.
    async ask(message, { nonce, tier, model, stillPending }) {
      const session = `${prefix}-${tier as JudgeTier}`;
      if (!(await ensure(session, model))) return null;
      // A trust / other dialog would take the request's Enter: never send, never auto-accept.
      const blocker = approverBlocker(await deps.capture(session));
      if (blocker) return { aborted: 'approver-dialog', detail: approverBlockedReason(blocker, session) };
      if (!(await deps.send(session, message))) return null;
      try {
        for (;;) {
          const content = await deps.capture(session);
          if (content) {
            const r = parseJudgeAnswer(content, nonce);
            if (r.output || r.invalid) return content;
          }
          if (!(await deps.exists(session))) return { aborted: 'approver-gone' };
          if (stillPending && !(await stillPending())) return { aborted: 'prompt-changed' };
          await deps.sleep(pollMs);
        }
      } finally {
        deps.clear?.(session);
      }
    },
  };
}
