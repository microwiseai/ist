/**
 * Format a JudgeRequest into the message sent to the bot (design §3B.3).
 * The window text is passed verbatim — no option parsing.
 */
import { createHash } from 'crypto';
import type { JudgeMode, JudgeRequest } from './types.js';
import { JUDGE_GUIDELINES, effectivePrinciples } from './principles.js';

export const ALL_MODES: readonly JudgeMode[] = ['input', 'cancel-reply', 'escalate'];

/** Normalize + hash a window when the caller did not supply `window.hash`. */
export function windowSignature(text: string): string {
  const norm = text
    // mask spinner glyphs and clock-like tokens so redraws don't change the hash
    .replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✻✽✶✳✢·]/g, '')
    .replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, '#time')
    .replace(/\b\d+(\.\d+)?s\b/g, '#dur')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0)
    .join('\n');
  return 'sha256:' + createHash('sha256').update(norm).digest('hex');
}

function modeWord(m: JudgeMode): string {
  return m === 'cancel-reply' ? 'cancel' : m;
}

export function formatJudgeRequest(req: JudgeRequest, nonce: string): string {
  const s = req.session;
  const w = req.window;
  const g = req.gate;
  const modes = (req.respond && req.respond.length ? req.respond : ALL_MODES).map(modeWord);
  const entry = g.entry
    ? `${g.entry.id}${g.entry.match ? ` (${g.entry.match})` : ''}${g.entry.scope ? ` scope=${g.entry.scope}` : ''}${g.entry.note ? ` note="${g.entry.note}"` : ''}`
    : 'null';
  const segs = (g.segments ?? [])
    .map((x) => `  - ${x.effect}${x.entry ? ` [${x.entry}]` : ''}: ${x.text}`)
    .join('\n');
  const principles = effectivePrinciples(req.principles).map((p) => `  - ${p}`).join('\n');
  const lines = w.lines ?? w.text.split('\n').length;

  const grammar: string[] = [];
  if (modes.includes('input')) grammar.push(`  [SBOT_DECISION] ${nonce} input "<text>" [enter|noenter]`);
  if (modes.includes('cancel')) grammar.push(`  [SBOT_DECISION] ${nonce} cancel "<natural-language reply>" [once]`);
  grammar.push(`  [SBOT_DECISION] ${nonce} escalate "<reason>"`);

  return `[JUDGE REQUEST]
[SBOT_REQ] ${nonce}
pending: ${req.pending}
session: ${s.name}  profile: ${s.profile ?? '-'}  manager: ${s.manager ?? '-'}  cli: ${s.cli ?? '-'}
gate: effect=${g.effect} entry=${entry} reason="${g.reason}"
${segs ? `segments:\n${segs}\n` : ''}window: ${lines} lines, ${w.omittedLines ?? 0} omitted, method=${w.method ?? 'tail'}${w.snap ? `, full=${w.snap}` : ''}
──── prompt window ────
${w.text}
──── end of window ────
principles:
${principles}

${JUDGE_GUIDELINES}

Allowed answers: ${modes.join(' | ')}${modes.includes('escalate') ? '' : ' | escalate'}
Reply on ONE line (strings are JSON-quoted), echoing nonce ${nonce}:
${grammar.join('\n')}
Output the [SBOT_DECISION] line immediately, no preamble.`;
}
