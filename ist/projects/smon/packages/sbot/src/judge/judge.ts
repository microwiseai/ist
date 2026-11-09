/**
 * Judge — runs one JudgeRequest through cache → LLM → guards → JudgeOutput.
 *
 * Code-level guards are about the GATE, never about the screen layout:
 *   - hold                → escalate without an LLM call (a human/manager decides)
 *   - block               → only cancel-reply/escalate are offered; an `input` is refused
 *   - pass                → a cancel-reply would reverse the pass → escalate instead
 *   - mode not in respond → escalate
 *   - no/invalid answer   → escalate (legacy `select N`, garbage, approver session gone)
 *   - prompt closed/changed while waiting → escalate with `discarded: true`
 *   - there is no time limit: elapsed time never escalates (2.6.4)
 */
import type { JudgeLLM, JudgeMode, JudgeOutput, JudgeRequest, JudgeResult } from './types.js';
import { ALL_MODES, formatJudgeRequest, windowSignature } from './request.js';
import { parseJudgeAnswer } from './answer.js';
import { AnswerCache } from './cache.js';
import { DEFAULT_JUDGE_CONFIG, JudgeConfig, modelFor, tierFor } from './config.js';

export interface JudgeOptions {
  llm: JudgeLLM;
  config?: JudgeConfig;
  /** Shared cache instance (default: a new one from config.cache). */
  cache?: AnswerCache;
  nonce?: () => string;
  now?: () => number;
  /**
   * Is the prompt `req` describes still the one on screen? Polled while the
   * LLM is judging; false ends the wait and discards the answer.
   */
  stillPending?: (req: JudgeRequest) => boolean | Promise<boolean>;
}

let counter = 0;
function defaultNonce(): string {
  counter += 1;
  return `jdg-${Date.now().toString(36)}-${counter.toString(36)}`;
}

/** Modes actually offered for this request (block never offers input). */
export function allowedModes(req: JudgeRequest): JudgeMode[] {
  const base = req.respond && req.respond.length ? req.respond : [...ALL_MODES];
  const modes = req.gate.effect === 'block' ? base.filter((m) => m !== 'input') : [...base];
  if (!modes.includes('escalate')) modes.push('escalate'); // escalate is always possible
  return modes;
}

export class Judge {
  private llm: JudgeLLM;
  readonly config: JudgeConfig;
  readonly cache: AnswerCache;
  private nonce: () => string;
  private now: () => number;
  private stillPending?: (req: JudgeRequest) => boolean | Promise<boolean>;

  constructor(opts: JudgeOptions) {
    this.llm = opts.llm;
    this.config = opts.config ?? DEFAULT_JUDGE_CONFIG;
    this.cache = opts.cache ?? new AnswerCache(this.config.cache);
    this.nonce = opts.nonce ?? defaultNonce;
    this.now = opts.now ?? Date.now;
    this.stillPending = opts.stillPending;
  }

  /** Signature the request's answer is keyed on (window.hash, else computed). */
  signatureOf(req: JudgeRequest): string {
    return req.window.hash || windowSignature(req.window.text ?? '');
  }

  async decide(req: JudgeRequest): Promise<JudgeResult> {
    const t0 = this.now();
    const signature = this.signatureOf(req);
    const done = (output: JudgeOutput, source: JudgeResult['source'], extra: Partial<JudgeResult> = {}): JudgeResult => ({
      pending: req.pending,
      output,
      source,
      signature,
      elapsedMs: this.now() - t0,
      ...extra,
    });
    const esc = (why: string, extra?: Partial<JudgeResult>) => done({ mode: 'escalate', why }, 'guard', extra);

    if (!req.pending || !req.window || !req.window.text || !req.window.text.trim()) {
      return esc('invalid judge request (missing pending or empty window)');
    }
    if (req.gate.effect === 'hold') {
      return esc(`passbook hold${req.gate.entry ? ` (${req.gate.entry.id})` : ''}: ${req.gate.reason}`);
    }

    const modes = allowedModes(req);
    const key = this.cache.keyFor(req, signature);
    if (this.config.cache.enabled && modes.includes('input')) {
      const hit = this.cache.get(key);
      if (hit) return done(hit, 'cache');
    }

    const tier = tierFor(req);
    const nonce = this.nonce();
    const message = formatJudgeRequest({ ...req, respond: modes }, nonce);
    const stillPending = this.stillPending;
    let reply: Awaited<ReturnType<JudgeLLM['ask']>> = null;
    try {
      reply = await this.llm.ask(message, {
        nonce,
        tier,
        model: modelFor(this.config, tier),
        ...(stillPending ? { stillPending: () => stillPending(req) } : {}),
      });
    } catch (e) {
      return esc(`judge LLM failed: ${(e as Error).message}`, { tier });
    }
    if (reply == null) return esc('judge gave no answer', { tier });
    if (typeof reply !== 'string') {
      if (reply.aborted === 'approver-gone') return esc('approver session gone', { tier });
      if (reply.aborted === 'approver-dialog') return esc(reply.detail ?? 'approver session shows a dialog — request not sent', { tier });
      return esc('target prompt closed or changed — answer discarded', { tier, discarded: true });
    }
    const content = reply;

    const parsed = parseJudgeAnswer(content, nonce);
    if (!parsed.output) return esc('unparseable judge answer', { tier });
    const out = parsed.output;
    const extra = { tier, raw: parsed.raw };

    if (!modes.includes(out.mode)) {
      return esc(`judge answered '${out.mode}', not allowed (gate=${req.gate.effect})`, extra);
    }
    if (req.gate.effect === 'pass' && out.mode === 'cancel-reply') {
      return esc(`judge tried to reverse a passbook pass: ${out.reply}`, extra);
    }

    if (this.config.cache.enabled) this.cache.put(key, out);
    return done(out, 'llm', extra);
  }

  /**
   * Report how a typed answer worked out. A failure evicts the cached input so
   * the next identical window goes back to the LLM.
   */
  reportOutcome(req: JudgeRequest, ok: boolean): void {
    if (!ok) this.cache.evict(this.cache.keyFor(req, this.signatureOf(req)));
  }
}
