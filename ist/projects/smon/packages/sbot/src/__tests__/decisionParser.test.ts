import { describe, it, expect } from 'vitest';
import {
  parseDecisionBody,
  parseSbotDecision,
  projectToDecision,
} from '../strategies/decisionParser.js';

describe('parseDecisionBody — rich [SBOT_DECISION] grammar', () => {
  it('legacy verbs parse to their own kind', () => {
    expect(parseDecisionBody('approve')).toEqual({ kind: 'approve' });
    expect(parseDecisionBody('reject')).toEqual({ kind: 'reject' });
    expect(parseDecisionBody('escalate')).toEqual({ kind: 'escalate' });
    expect(parseDecisionBody('abstain')).toEqual({ kind: 'abstain' });
  });

  it('select <n>', () => {
    expect(parseDecisionBody('select 3')).toEqual({ kind: 'select', index: 3 });
  });

  it('multiSelect <a,b,c>', () => {
    expect(parseDecisionBody('multiSelect 1,3')).toEqual({ kind: 'multiSelect', indices: [1, 3] });
    expect(parseDecisionBody('multiSelect 2, 4, 6')).toEqual({ kind: 'multiSelect', indices: [2, 4, 6] });
  });

  it('text <free>', () => {
    expect(parseDecisionBody('text needs a staging plan')).toEqual({ kind: 'text', text: 'needs a staging plan' });
  });

  it('selectThenText <n> | <free>', () => {
    expect(parseDecisionBody('selectThenText 2 | deploy staging only')).toEqual({
      kind: 'selectThenText',
      index: 2,
      text: 'deploy staging only',
    });
  });

  it('is case-insensitive on the kind keyword', () => {
    expect(parseDecisionBody('SELECT 4')).toEqual({ kind: 'select', index: 4 });
    expect(parseDecisionBody('MultiSelect 1,2')).toEqual({ kind: 'multiSelect', indices: [1, 2] });
  });

  describe('malformed → null', () => {
    it('empty', () => {
      expect(parseDecisionBody('')).toBeNull();
      expect(parseDecisionBody('   ')).toBeNull();
    });
    it('select without valid index', () => {
      expect(parseDecisionBody('select')).toBeNull();
      expect(parseDecisionBody('select x')).toBeNull();
      expect(parseDecisionBody('select 0')).toBeNull();
    });
    it('multiSelect with a bad element', () => {
      expect(parseDecisionBody('multiSelect 1,x')).toBeNull();
      expect(parseDecisionBody('multiSelect')).toBeNull();
    });
    it('text with no content', () => {
      expect(parseDecisionBody('text')).toBeNull();
    });
    it('selectThenText missing pipe or text', () => {
      expect(parseDecisionBody('selectThenText 2 no pipe')).toBeNull();
      expect(parseDecisionBody('selectThenText 2 | ')).toBeNull();
    });
    it('unknown kind', () => {
      expect(parseDecisionBody('frobnicate 3')).toBeNull();
    });
  });

  describe('H1 defense #2 — placeholder / grammar-example bodies → null', () => {
    it('rejects an angle-bracket grammar body (the instruction line)', () => {
      expect(parseDecisionBody('<approve | reject | escalate | abstain | select N | multiSelect a,b | text MSG | selectThenText N | MSG>')).toBeNull();
    });
    it('rejects angle-bracket single verbs', () => {
      expect(parseDecisionBody('<approve>')).toBeNull();
      expect(parseDecisionBody('<approve|escalate>')).toBeNull();
    });
    it('rejects placeholder index/text tokens', () => {
      expect(parseDecisionBody('select N')).toBeNull();
      expect(parseDecisionBody('multiSelect a,b')).toBeNull();
      expect(parseDecisionBody('text <message>')).toBeNull();
      expect(parseDecisionBody('selectThenText N | <message>')).toBeNull();
    });
    it('still accepts a real message that merely contains angle brackets mid-text', () => {
      // Not a pure placeholder → allowed.
      expect(parseDecisionBody('text deploy to the <staging> box')).toEqual({
        kind: 'text',
        text: 'deploy to the <staging> box',
      });
    });
  });
});

describe('projectToDecision — legacy 4-verb projection', () => {
  it('rich selection kinds project to approve', () => {
    expect(projectToDecision({ kind: 'select', index: 1 })).toBe('approve');
    expect(projectToDecision({ kind: 'multiSelect', indices: [1] })).toBe('approve');
    expect(projectToDecision({ kind: 'text', text: 'x' })).toBe('approve');
    expect(projectToDecision({ kind: 'selectThenText', index: 1, text: 'x' })).toBe('approve');
    expect(projectToDecision({ kind: 'approve' })).toBe('approve');
  });
  it('non-affirmative kinds project to themselves', () => {
    expect(projectToDecision({ kind: 'reject' })).toBe('reject');
    expect(projectToDecision({ kind: 'escalate' })).toBe('escalate');
    expect(projectToDecision({ kind: 'abstain' })).toBe('abstain');
  });
});

describe('parseSbotDecision — nonce-anchored scan (ApprovalResult shape)', () => {
  const N = 'req-abc-1';

  it('LEGACY REGRESSION: approve → identical decision/reason/riskLevel + structured', () => {
    const r = parseSbotDecision(`[SBOT_DECISION] ${N} approve\n[SBOT_REASON] looks safe`, N);
    expect(r).toEqual({
      decision: 'approve',
      reason: 'looks safe',
      riskLevel: 'safe',
      structured: { kind: 'approve' },
    });
  });

  it('LEGACY REGRESSION: reject → dangerous, escalate/abstain → moderate', () => {
    expect(parseSbotDecision(`[SBOT_DECISION] ${N} reject`, N)).toMatchObject({ decision: 'reject', riskLevel: 'dangerous' });
    expect(parseSbotDecision(`[SBOT_DECISION] ${N} escalate`, N)).toMatchObject({ decision: 'escalate', riskLevel: 'moderate' });
    expect(parseSbotDecision(`[SBOT_DECISION] ${N} abstain`, N)).toMatchObject({ decision: 'abstain', riskLevel: 'moderate' });
  });

  it('rich select → decision=approve (legacy projection) + structured + safe', () => {
    const r = parseSbotDecision(`[SBOT_DECISION] ${N} select 3\n[SBOT_REASON] option 3 is the safe read`, N);
    expect(r).toEqual({
      decision: 'approve',
      reason: 'option 3 is the safe read',
      riskLevel: 'safe',
      structured: { kind: 'select', index: 3 },
    });
  });

  it('rich multiSelect / text / selectThenText attach structured, project to approve', () => {
    expect(parseSbotDecision(`[SBOT_DECISION] ${N} multiSelect 1,3`, N)).toMatchObject({
      decision: 'approve',
      structured: { kind: 'multiSelect', indices: [1, 3] },
    });
    expect(parseSbotDecision(`[SBOT_DECISION] ${N} text hold off please`, N)).toMatchObject({
      decision: 'approve',
      structured: { kind: 'text', text: 'hold off please' },
    });
    expect(parseSbotDecision(`[SBOT_DECISION] ${N} selectThenText 2 | staging`, N)).toMatchObject({
      decision: 'approve',
      structured: { kind: 'selectThenText', index: 2, text: 'staging' },
    });
  });

  it('reason defaults to "AI decision" when no [SBOT_REASON]', () => {
    expect(parseSbotDecision(`[SBOT_DECISION] ${N} approve`, N)?.reason).toBe('AI decision');
  });

  describe('nonce-anchoring / stale guard', () => {
    it('ignores a decision carrying a DIFFERENT nonce', () => {
      expect(parseSbotDecision(`[SBOT_DECISION] req-stale-9 escalate`, N)).toBeNull();
    });

    it('picks the FRESH nonce when a stale decision is also on screen', () => {
      const blob =
        `[SBOT_DECISION] req-stale-9 escalate\n[SBOT_REASON] old\n` +
        `[SBOT_DECISION] ${N} approve\n[SBOT_REASON] fresh ok`;
      expect(parseSbotDecision(blob, N)).toMatchObject({ decision: 'approve', reason: 'fresh ok' });
    });

    it('does not pick up a stale [SBOT_REASON] ABOVE the fresh decision', () => {
      const blob = `[SBOT_REASON] stale reason\n[SBOT_DECISION] ${N} approve`;
      expect(parseSbotDecision(blob, N)?.reason).toBe('AI decision');
    });

    it('skips a malformed line with the nonce and finds a later valid one', () => {
      const blob = `[SBOT_DECISION] ${N} select notanumber\n[SBOT_DECISION] ${N} select 2`;
      expect(parseSbotDecision(blob, N)).toMatchObject({ structured: { kind: 'select', index: 2 } });
    });

    it('returns null when the only line for this nonce is malformed', () => {
      expect(parseSbotDecision(`[SBOT_DECISION] ${N} garbage`, N)).toBeNull();
    });

    it('finds the decision embedded in a larger pane capture', () => {
      const pane = `user@host$ cmd\n● Bash(deploy)\n[SBOT_DECISION] ${N} select 1\n❯ 1. Yes`;
      expect(parseSbotDecision(pane, N)).toMatchObject({ structured: { kind: 'select', index: 1 } });
    });
  });

  describe('H1 defense #1+#3 — prompt echo must not false-approve; freshest wins', () => {
    // The request instruction line the approver sees (placeholder nonce + angle
    // bracket grammar). It carries the marker but NOT a real decision.
    const promptEcho =
      `[SBOT_REQ] ${N}\n` +
      `[SBOT_DECISION] <nonce> <approve | reject | escalate | abstain | select N | multiSelect a,b | text MSG | selectThenText N | MSG>`;

    it('prompt echo alone → null (no false-approve before the bot decides)', () => {
      expect(parseSbotDecision(promptEcho, N)).toBeNull();
    });

    it('even if the bot substitutes the REAL nonce into the grammar line → still null (angle-bracket body)', () => {
      const echoWithRealNonce = `[SBOT_DECISION] ${N} <approve | reject | select N | ...>`;
      expect(parseSbotDecision(echoWithRealNonce, N)).toBeNull();
    });

    it('prompt echo + bot real select → picks the bot select (not the echo)', () => {
      const pane = `${promptEcho}\n[SBOT_DECISION] ${N} select 3\n[SBOT_REASON] third`;
      expect(parseSbotDecision(pane, N)).toMatchObject({
        decision: 'approve',
        structured: { kind: 'select', index: 3 },
        reason: 'third',
      });
    });

    it('prompt echo + bot approve → approve (the bot decision)', () => {
      const pane = `${promptEcho}\n[SBOT_DECISION] ${N} approve`;
      expect(parseSbotDecision(pane, N)).toMatchObject({ decision: 'approve', structured: { kind: 'approve' } });
    });

    it('freshest wins: two valid same-nonce lines → the LAST one', () => {
      const pane = `[SBOT_DECISION] ${N} escalate\n[SBOT_DECISION] ${N} select 2`;
      expect(parseSbotDecision(pane, N)).toMatchObject({ decision: 'approve', structured: { kind: 'select', index: 2 } });
    });
  });
});
