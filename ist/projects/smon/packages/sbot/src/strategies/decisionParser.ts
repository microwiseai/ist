/**
 * decisionParser — sbot-local parser for the rich `[SBOT_DECISION]` grammar
 * (WS4 Track2). Pure + dependency-free so it is directly unit-testable.
 *
 * Grammar (body = the text AFTER `[SBOT_DECISION] <nonce> `):
 *   approve | reject | escalate | abstain          (legacy 4 verbs — unchanged)
 *   select <n>
 *   multiSelect <a,b,c>
 *   text <free text…>
 *   selectThenText <n> | <free text…>
 *
 * This mirrors @ist/smon-responder's `parseStructuredResponse` grammar by
 * CONTRACT (not shared code — sbot must not depend on smon). The response side
 * (Track3) bridges `StructuredDecision` → responder `StructuredResponse`.
 *
 * ADDITIVE guarantee: the 4 legacy verbs map to the exact same `decision` (and
 * `riskLevel`) as before; rich kinds project `decision='approve'` and attach the
 * parsed `structured`, so existing consumers reading only `decision` are
 * unaffected.
 */

import type { Decision, StructuredDecision } from './index.js';

export interface ParsedSbotDecision {
  decision: Decision;
  reason: string;
  riskLevel: 'safe' | 'moderate' | 'dangerous';
  structured: StructuredDecision;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseIndex(token: string): number | null {
  if (!/^\d+$/.test(token)) return null;
  const n = Number(token);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

/** True for a bare angle-bracket placeholder like `<message>` (a grammar example, not a real value). */
function isPlaceholder(s: string): boolean {
  return /^<.*>$/.test(s.trim());
}

/** Legacy 4-verb projection of a structured decision. */
export function projectToDecision(structured: StructuredDecision): Decision {
  switch (structured.kind) {
    case 'reject':
      return 'reject';
    case 'escalate':
      return 'escalate';
    case 'abstain':
      return 'abstain';
    // approve + all rich selection kinds are affirmative → legacy 'approve'.
    case 'approve':
    case 'select':
    case 'multiSelect':
    case 'text':
    case 'selectThenText':
      return 'approve';
  }
}

/**
 * Parse the decision BODY (text after the nonce) into a StructuredDecision, or
 * null when malformed. Case-insensitive on the kind keyword.
 */
export function parseDecisionBody(body: string): StructuredDecision | null {
  const trimmed = body.trim();
  if (trimmed.length === 0) return null;

  // H1 defense (#2): reject placeholder / grammar-example bodies so the request
  // instruction line can never be misread as a real decision. Angle-bracket
  // wrapped bodies (e.g. `<approve | reject | ...>`, `<msg>`) are examples, not
  // answers. Real answers never start with '<'.
  if (trimmed.startsWith('<')) return null;

  const sp = trimmed.search(/\s/);
  const kind = (sp === -1 ? trimmed : trimmed.slice(0, sp)).toLowerCase();
  const rest = sp === -1 ? '' : trimmed.slice(sp + 1).trim();

  // Extra guard: a kind token carrying angle brackets is a placeholder.
  if (kind.includes('<') || kind.includes('>')) return null;

  switch (kind) {
    case 'approve':
      return { kind: 'approve' };
    case 'reject':
      return { kind: 'reject' };
    case 'escalate':
      return { kind: 'escalate' };
    case 'abstain':
      return { kind: 'abstain' };

    case 'select': {
      const index = parseIndex(rest);
      return index === null ? null : { kind: 'select', index };
    }

    case 'multiselect': {
      const parts = rest.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
      if (parts.length === 0) return null;
      const indices: number[] = [];
      for (const p of parts) {
        const i = parseIndex(p);
        if (i === null) return null;
        indices.push(i);
      }
      return { kind: 'multiSelect', indices };
    }

    case 'text': {
      if (rest.length === 0 || isPlaceholder(rest)) return null;
      return { kind: 'text', text: rest };
    }

    case 'selectthentext': {
      const pipe = rest.indexOf('|');
      if (pipe === -1) return null;
      const index = parseIndex(rest.slice(0, pipe).trim());
      const text = rest.slice(pipe + 1).trim();
      if (index === null || text.length === 0 || isPlaceholder(text)) return null;
      return { kind: 'selectThenText', index, text };
    }

    default:
      return null;
  }
}

function riskFor(decision: Decision): 'safe' | 'moderate' | 'dangerous' {
  // Preserved from the pre-Track2 mapping (approve=safe, reject=dangerous, else moderate).
  return decision === 'approve' ? 'safe' : decision === 'reject' ? 'dangerous' : 'moderate';
}

/**
 * Scan approver pane `content` for the LAST (freshest) valid `[SBOT_DECISION]`
 * line whose nonce matches `nonce`, returning the full parsed result (or null
 * when no valid line for this nonce exists — the caller then keeps polling /
 * times out).
 *
 * Two guards:
 *   - Nonce-anchoring (stale-decision guard): a decision from a previous round
 *     carries a different nonce and is skipped — only lines with the CURRENT
 *     nonce count, so a stale line never wins even when both are on screen.
 *   - Freshest/LAST wins (H1 defense #3): the request instruction (prompt echo)
 *     appears BEFORE the bot's real answer in the pane. Taking the LAST valid
 *     line ensures the bot's actual decision beats any earlier echo/quote, and
 *     keeps this parser symmetric with @ist/smon-responder's last-wins parser.
 */
export function parseSbotDecision(content: string, nonce: string): ParsedSbotDecision | null {
  const lineRe = new RegExp(`\\[SBOT_DECISION\\]\\s+${escapeRegExp(nonce)}\\s+(.+)`, 'i');
  const lines = content.split('\n');

  let chosenIndex = -1;
  let chosen: StructuredDecision | null = null;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(lineRe);
    if (!m) continue;
    const structured = parseDecisionBody(m[1].trim());
    if (!structured) continue; // malformed / placeholder line carrying this nonce → ignore
    chosenIndex = i; // keep scanning: later valid lines override earlier ones
    chosen = structured;
  }

  if (!chosen) return null;

  const decision = projectToDecision(chosen);
  // Reason: the optional [SBOT_REASON] on a line FOLLOWING the chosen decision
  // (so a stale reason from a previous round above it is not picked up).
  const after = lines.slice(chosenIndex + 1).join('\n');
  const reasonMatch = after.match(/\[SBOT_REASON\]\s*(.+)/i);
  const reason = reasonMatch ? reasonMatch[1].trim() : 'AI decision';

  return { decision, reason, riskLevel: riskFor(decision), structured: chosen };
}
