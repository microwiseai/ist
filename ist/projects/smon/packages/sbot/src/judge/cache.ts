/**
 * Window-signature answer cache (manager decision for §13-8 latency).
 *
 * When the bot already answered the SAME window (same signature, same gate
 * effect/entry, same session scope) with an `input`, re-use that input instead
 * of calling the LLM again. Only `input` answers are cached; cancel/escalate
 * always go to the LLM (they carry situational text). A failed outcome
 * (`reportOutcome(sig, false)`) evicts the entry so a bad answer cannot loop.
 */
import type { JudgeOutput, JudgeRequest } from './types.js';

export type CacheScope = 'session' | 'crew';

export interface AnswerCacheOptions {
  ttlMs?: number;      // default 24h
  max?: number;        // default 500 (LRU-ish: oldest insert evicted)
  scope?: CacheScope;  // default 'session' (conservative); 'crew' = profile+manager+cli
  now?: () => number;  // test seam
}

type InputOutput = Extract<JudgeOutput, { mode: 'input' }>;

interface Slot { output: InputOutput; at: number; hits: number }

export class AnswerCache {
  private map = new Map<string, Slot>();
  private ttlMs: number;
  private max: number;
  private scope: CacheScope;
  private now: () => number;

  constructor(opts: AnswerCacheOptions = {}) {
    this.ttlMs = opts.ttlMs ?? 24 * 60 * 60 * 1000;
    this.max = opts.max ?? 500;
    this.scope = opts.scope ?? 'session';
    this.now = opts.now ?? Date.now;
  }

  /** Cache key: window signature + gate effect/entry + session scope. */
  keyFor(req: JudgeRequest, signature: string): string {
    const s = req.session;
    const who = this.scope === 'session'
      ? `s=${s.name}`
      : `p=${s.profile ?? ''}|m=${s.manager ?? ''}|c=${s.cli ?? ''}`;
    return `${signature}|g=${req.gate.effect}:${req.gate.entry?.id ?? ''}|${who}`;
  }

  get(key: string): InputOutput | null {
    const slot = this.map.get(key);
    if (!slot) return null;
    if (this.now() - slot.at > this.ttlMs) {
      this.map.delete(key);
      return null;
    }
    slot.hits++;
    return slot.output;
  }

  put(key: string, output: JudgeOutput): void {
    if (output.mode !== 'input') return;
    this.map.delete(key);
    this.map.set(key, { output, at: this.now(), hits: 0 });
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  evict(key: string): void {
    this.map.delete(key);
  }

  get size(): number {
    return this.map.size;
  }
}
