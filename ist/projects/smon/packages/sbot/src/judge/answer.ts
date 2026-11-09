/**
 * Judge answer grammar (design §3B.3) — one line, nonce-anchored, last wins:
 *
 *   [SBOT_DECISION] <nonce> input "<text>" [enter|noenter]
 *   [SBOT_DECISION] <nonce> cancel "<natural-language reply>" [once]
 *   [SBOT_DECISION] <nonce> escalate "<reason>"
 *   [SBOT_DECISION] <nonce> abstain            (→ escalate, why "abstain")
 *
 * Quoted strings are JSON string literals (\" and \\n escapes). The removed
 * legacy forms (approve/reject/select/multiSelect/text/selectThenText) are NOT
 * accepted: they parse to null and the judge escalates.
 */
import type { JudgeOutput } from './types.js';

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Read a leading JSON string literal; returns [value, rest] or null. */
function readQuoted(s: string): [string, string] | null {
  const t = s.trimStart();
  if (!t.startsWith('"')) return null;
  let i = 1;
  while (i < t.length) {
    const c = t[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '"') break;
    i++;
  }
  if (i >= t.length) return null;
  try {
    const v = JSON.parse(t.slice(0, i + 1));
    return typeof v === 'string' ? [v, t.slice(i + 1).trim()] : null;
  } catch {
    return null;
  }
}

/** Parse the body after `[SBOT_DECISION] <nonce> `. Null when malformed. */
export function parseJudgeBody(body: string): JudgeOutput | null {
  const trimmed = body.trim();
  if (!trimmed || trimmed.startsWith('<')) return null; // grammar placeholder echo
  const sp = trimmed.search(/\s/);
  const verb = (sp === -1 ? trimmed : trimmed.slice(0, sp)).toLowerCase();
  const rest = sp === -1 ? '' : trimmed.slice(sp + 1);

  switch (verb) {
    case 'input': {
      const q = readQuoted(rest);
      if (!q) return null;
      const [text, tail] = q;
      if (text.length === 0 || /^<.*>$/.test(text)) return null;
      const flag = tail.toLowerCase();
      if (flag !== '' && flag !== 'enter' && flag !== 'noenter') return null;
      return { mode: 'input', text, enter: flag !== 'noenter' };
    }
    case 'cancel': {
      const q = readQuoted(rest);
      if (!q) return null;
      const [reply, tail] = q;
      if (reply.trim().length === 0 || /^<.*>$/.test(reply)) return null;
      const flag = tail.toLowerCase();
      if (flag !== '' && flag !== 'once') return null;
      return flag === 'once' ? { mode: 'cancel-reply', reply, once: true } : { mode: 'cancel-reply', reply };
    }
    case 'escalate': {
      if (rest.trim() === '') return { mode: 'escalate', why: 'judge escalated (no reason)' };
      const q = readQuoted(rest);
      const why = q ? q[0] : rest.trim();
      if (/^<.*>$/.test(why)) return null;
      return { mode: 'escalate', why: why || 'judge escalated (no reason)' };
    }
    case 'abstain':
      return rest.trim() === '' ? { mode: 'escalate', why: 'abstain' } : null;
    default:
      return null;
  }
}

/**
 * Find the LAST valid decision line carrying `nonce` in `content`.
 * `invalid` is true when a line with this nonce exists but none parsed — the
 * caller should then escalate instead of waiting for more output.
 */
export function parseJudgeAnswer(
  content: string,
  nonce: string,
): { output: JudgeOutput; raw: string } | { output: null; invalid: boolean } {
  const lineRe = new RegExp(`\\[SBOT_DECISION\\]\\s+${escapeRegExp(nonce)}\\s+(.+)$`);
  let found: { output: JudgeOutput; raw: string } | null = null;
  let sawNonce = false;
  for (const line of content.split('\n')) {
    const m = line.match(lineRe);
    if (!m) continue;
    const body = m[1].trim();
    if (body.startsWith('<')) continue; // instruction echo, not an answer
    sawNonce = true;
    const out = parseJudgeBody(body);
    if (out) found = { output: out, raw: line.trim() };
  }
  return found ?? { output: null, invalid: sawNonce };
}

/** Serialize an output back into the wire grammar (for docs/tests/logs). */
export function formatJudgeAnswer(nonce: string, o: JudgeOutput): string {
  const q = (s: string) => JSON.stringify(s);
  switch (o.mode) {
    case 'input':
      return `[SBOT_DECISION] ${nonce} input ${q(o.text)} ${o.enter ? 'enter' : 'noenter'}`;
    case 'cancel-reply':
      return `[SBOT_DECISION] ${nonce} cancel ${q(o.reply)}${o.once ? ' once' : ''}`;
    case 'escalate':
      return `[SBOT_DECISION] ${nonce} escalate ${q(o.why)}`;
  }
}
