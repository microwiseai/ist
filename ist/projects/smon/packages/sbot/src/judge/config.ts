/**
 * Judge model configuration — separated per tier so a small/fast model can
 * confirm passbook passes (§13-8 (a)) while the default model judges the rest.
 *
 * Source: `~/.ist/sbot/config.json` → `judge` key (all fields optional):
 *   {
 *     "judge": {
 *       "model":        { "profile": "sbot", "cli": "claude", "env": { "ANTHROPIC_MODEL": "…" } },
 *       "confirmModel": { "profile": "sbot", "env": { "ANTHROPIC_MODEL": "<small model>" }, "label": "small" },
 *       "cache": { "enabled": true, "ttlMs": 86400000, "max": 500, "scope": "session" }
 *     }
 *   }
 * `confirmModel` absent → passes use `model` too.
 * There is no time limit on a judgment (owner decision 2026-10-10); a legacy
 * `timeoutMs` key is ignored.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import type { JudgeModelSpec, JudgeRequest, JudgeTier } from './types.js';
import type { CacheScope } from './cache.js';

export interface JudgeConfig {
  model: JudgeModelSpec;
  confirmModel?: JudgeModelSpec;
  cache: { enabled: boolean; ttlMs: number; max: number; scope: CacheScope };
}

export const DEFAULT_JUDGE_CONFIG: JudgeConfig = {
  model: { profile: 'sbot' },
  cache: { enabled: true, ttlMs: 24 * 60 * 60 * 1000, max: 500, scope: 'session' },
};

function asSpec(v: unknown): JudgeModelSpec | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const spec: JudgeModelSpec = {};
  if (typeof o.profile === 'string') spec.profile = o.profile;
  if (typeof o.cli === 'string') spec.cli = o.cli;
  if (typeof o.label === 'string') spec.label = o.label;
  if (o.env && typeof o.env === 'object') {
    const env: Record<string, string> = {};
    for (const [k, val] of Object.entries(o.env as Record<string, unknown>)) {
      if (typeof val === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) env[k] = val;
    }
    spec.env = env;
  }
  return spec;
}

/** Normalize a raw `judge` object (unknown/invalid fields → defaults). */
export function normalizeJudgeConfig(raw: unknown): JudgeConfig {
  const d = DEFAULT_JUDGE_CONFIG;
  if (!raw || typeof raw !== 'object') return { ...d, cache: { ...d.cache } };
  const o = raw as Record<string, unknown>;
  const c = (o.cache && typeof o.cache === 'object' ? o.cache : {}) as Record<string, unknown>;
  const num = (v: unknown, def: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : def);
  return {
    model: { ...d.model, ...(asSpec(o.model) ?? {}) },
    confirmModel: asSpec(o.confirmModel),
    cache: {
      enabled: typeof c.enabled === 'boolean' ? c.enabled : d.cache.enabled,
      ttlMs: num(c.ttlMs, d.cache.ttlMs),
      max: num(c.max, d.cache.max),
      scope: c.scope === 'crew' ? 'crew' : 'session',
    },
  };
}

/** Load from `~/.ist/sbot/config.json` (missing/corrupt → defaults). */
export function loadJudgeConfig(path: string = join(homedir(), '.ist', 'sbot', 'config.json')): JudgeConfig {
  try {
    const json = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    return normalizeJudgeConfig(json.judge);
  } catch {
    return normalizeJudgeConfig(undefined);
  }
}

/** Tier for a request: confirming a passbook pass → `confirm`, otherwise `judge`. */
export function tierFor(req: JudgeRequest): JudgeTier {
  return req.gate.effect === 'pass' ? 'confirm' : 'judge';
}

export function modelFor(cfg: JudgeConfig, tier: JudgeTier): JudgeModelSpec {
  return tier === 'confirm' && cfg.confirmModel ? { ...cfg.model, ...cfg.confirmModel } : cfg.model;
}
