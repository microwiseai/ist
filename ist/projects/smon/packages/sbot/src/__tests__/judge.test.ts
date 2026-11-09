import { describe, it, expect } from 'vitest';
import { approverWorkspace } from '../approverScreen.js';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import {
  Judge,
  AnswerCache,
  parseJudgeAnswer,
  parseJudgeBody,
  formatJudgeAnswer,
  formatJudgeRequest,
  windowSignature,
  normalizeJudgeConfig,
  modelFor,
  createSessionJudgeLLM,
  startArgs,
  REMEMBER_PRINCIPLE,
  JUDGE_PRINCIPLES,
  JUDGE_GUIDELINES,
} from '../judge/index.js';
import type { JudgeLLM, JudgeRequest, JudgeTier, JudgeModelSpec } from '../judge/index.js';

const xrefScreen = readFileSync(join(__dirname, 'fixtures', 'xref-binary-bracket-echo.screen.txt'), 'utf8');

function req(over: Partial<JudgeRequest> = {}): JudgeRequest {
  return {
    pending: 'pd_7f3a91c2',
    session: { name: 'smon-mgr-a-xref', profile: 'tda-worker', manager: 'smon-mgr', cli: 'claude' },
    window: { text: xrefScreen, method: 'diff', omittedLines: 0 },
    gate: { effect: 'none', entry: null, reason: 'tierD:no-match' },
    ...over,
  };
}

/** Fake LLM: fixed reply per call; `{N}` is replaced with the request nonce. */
function fakeLLM(replies: Array<string | null | Error>) {
  const calls: Array<{ message: string; nonce: string; tier: JudgeTier; model: JudgeModelSpec }> = [];
  const llm: JudgeLLM = {
    async ask(message, { nonce, tier, model }) {
      calls.push({ message, nonce, tier, model });
      const r = replies[Math.min(calls.length - 1, replies.length - 1)];
      if (r instanceof Error) throw r;
      return r == null ? null : r.replace(/\{N\}/g, nonce);
    },
  };
  return { llm, calls };
}

let n = 0;
const nonce = () => `jdg-t-${++n}`;

describe('answer grammar', () => {
  it('parses input/cancel/escalate/abstain', () => {
    expect(parseJudgeBody('input "1"')).toEqual({ mode: 'input', text: '1', enter: true });
    expect(parseJudgeBody('input "1" noenter')).toEqual({ mode: 'input', text: '1', enter: false });
    expect(parseJudgeBody('cancel "hold: use X \\"quoted\\""')).toEqual({ mode: 'cancel-reply', reply: 'hold: use X "quoted"' });
    expect(parseJudgeBody('cancel "approved, run again" once')).toEqual({ mode: 'cancel-reply', reply: 'approved, run again', once: true });
    expect(parseJudgeBody('escalate "cannot tell"')).toEqual({ mode: 'escalate', why: 'cannot tell' });
    expect(parseJudgeBody('abstain')).toEqual({ mode: 'escalate', why: 'abstain' });
  });

  it('rejects legacy forms and placeholders', () => {
    for (const b of ['select 1', 'approve', 'multiSelect 1,2', 'text hi', 'input 1', 'input "<text>"', 'input "1" maybe', '<input>', 'cancel ""'])
      expect(parseJudgeBody(b)).toBeNull();
  });

  it('nonce-anchored, last valid wins, invalid flagged', () => {
    const c = ['[SBOT_DECISION] other input "2"', '[SBOT_DECISION] n1 input "<text>" [enter|noenter]', '[SBOT_DECISION] n1 input "2"', '[SBOT_DECISION] n1 input "1" enter'].join('\n');
    const r = parseJudgeAnswer(c, 'n1');
    expect(r.output).toEqual({ mode: 'input', text: '1', enter: true });
    const bad = parseJudgeAnswer('[SBOT_DECISION] n1 select 1', 'n1');
    expect(bad).toEqual({ output: null, invalid: true });
    expect(parseJudgeAnswer('nothing', 'n1')).toEqual({ output: null, invalid: false });
  });

  it('format round-trips', () => {
    for (const o of [
      { mode: 'input' as const, text: 'a "b"', enter: false },
      { mode: 'cancel-reply' as const, reply: 'x\ny', once: true },
      { mode: 'escalate' as const, why: 'w' },
    ]) {
      expect(parseJudgeAnswer(formatJudgeAnswer('nn', o), 'nn').output).toEqual(o);
    }
  });
});

describe('request message', () => {
  it('carries pending, identity, gate, whole window verbatim and the remember principle', () => {
    const m = formatJudgeRequest(req({ gate: { effect: 'pass', entry: { id: 'p_3fa1c2d9', match: 'cmd:skit prompt' }, reason: 'passbook' } }), 'N1');
    expect(m).toContain('[SBOT_REQ] N1');
    expect(m).toContain('pending: pd_7f3a91c2');
    expect(m).toContain('profile: tda-worker  manager: smon-mgr  cli: claude');
    expect(m).toContain('effect=pass entry=p_3fa1c2d9 (cmd:skit prompt)');
    expect(m).toContain(xrefScreen);
    expect(m).toContain(REMEMBER_PRINCIPLE);
    for (const p of JUDGE_PRINCIPLES) expect(m).toContain(p);
    expect(m).toContain('[SBOT_DECISION] N1 input "<text>"');
    // no CLI option parsing in the message (no enumerated "Options (binary)")
    expect(m).not.toMatch(/Options \(/);
  });

  it('signature ignores whitespace/spinner/clock noise', () => {
    expect(windowSignature('a  b\n\n✻ 12:30 c 3.2s')).toBe(windowSignature('a b\n 12:31 c 9s '));
    expect(windowSignature('a')).not.toBe(windowSignature('b'));
  });
});

describe('Judge', () => {
  it('none gate: LLM input answer is returned (judge tier)', async () => {
    const { llm, calls } = fakeLLM(['…\n[SBOT_DECISION] {N} input "1" enter']);
    const j = new Judge({ llm, nonce });
    const r = await j.decide(req());
    expect(r.output).toEqual({ mode: 'input', text: '1', enter: true });
    expect(r.source).toBe('llm');
    expect(calls[0].tier).toBe('judge');
  });

  it('pass gate uses the confirm tier with the separate (small) model', async () => {
    const { llm, calls } = fakeLLM(['[SBOT_DECISION] {N} input "1"']);
    const config = normalizeJudgeConfig({
      model: { profile: 'sbot', env: { ANTHROPIC_MODEL: 'big' } },
      confirmModel: { env: { ANTHROPIC_MODEL: 'small' }, label: 'small' },
    });
    const j = new Judge({ llm, nonce, config });
    await j.decide(req({ gate: { effect: 'pass', entry: { id: 'p_1' }, reason: '' } }));
    expect(calls[0].tier).toBe('confirm');
    expect(calls[0].model).toEqual({ profile: 'sbot', env: { ANTHROPIC_MODEL: 'small' }, label: 'small' });
    expect(modelFor(config, 'judge').env).toEqual({ ANTHROPIC_MODEL: 'big' });
  });

  it('same window signature re-uses the earlier input without an LLM call', async () => {
    const { llm, calls } = fakeLLM(['[SBOT_DECISION] {N} input "1"']);
    const j = new Judge({ llm, nonce });
    await j.decide(req());
    const again = await j.decide(req({ pending: 'pd_other' }));
    expect(again.source).toBe('cache');
    expect(again.output).toEqual({ mode: 'input', text: '1', enter: true });
    expect(calls).toHaveLength(1);
    // different gate effect or session → no reuse
    await j.decide(req({ gate: { effect: 'pass', entry: { id: 'p_1' }, reason: '' } }));
    await j.decide(req({ session: { name: 'other' } }));
    expect(calls).toHaveLength(3);
  });

  it('failed outcome evicts the cached input; cancel/escalate are not cached', async () => {
    const { llm, calls } = fakeLLM(['[SBOT_DECISION] {N} input "1"', '[SBOT_DECISION] {N} cancel "use Y instead"', '[SBOT_DECISION] {N} cancel "use Y instead"']);
    const j = new Judge({ llm, nonce });
    await j.decide(req());
    j.reportOutcome(req(), false);
    expect((await j.decide(req())).output.mode).toBe('cancel-reply');
    expect((await j.decide(req())).source).toBe('llm');
    expect(calls).toHaveLength(3);
  });

  it('cache TTL expiry and crew scope', () => {
    let t = 0;
    const c = new AnswerCache({ ttlMs: 10, scope: 'crew', now: () => t });
    const a = req();
    const b = req({ session: { ...a.session, name: 'smon-mgr-a-other' } });
    c.put(c.keyFor(a, 's'), { mode: 'input', text: '1', enter: true });
    expect(c.get(c.keyFor(b, 's'))).not.toBeNull(); // same profile+manager+cli
    t = 11;
    expect(c.get(c.keyFor(a, 's'))).toBeNull();
  });

  it('hold gate escalates without an LLM call', async () => {
    const { llm, calls } = fakeLLM(['[SBOT_DECISION] {N} input "1"']);
    const r = await new Judge({ llm, nonce }).decide(req({ gate: { effect: 'hold', entry: { id: 'p_h' }, reason: 'wide' } }));
    expect(r.output.mode).toBe('escalate');
    expect(r.source).toBe('guard');
    expect(calls).toHaveLength(0);
  });

  it('block gate: input is not offered and is refused; cancel-reply allowed', async () => {
    const block = { effect: 'block' as const, entry: { id: 'p_b' }, reason: 'seed' };
    const a = fakeLLM(['[SBOT_DECISION] {N} input "1"']);
    const r = await new Judge({ llm: a.llm, nonce }).decide(req({ gate: block }));
    expect(r.output.mode).toBe('escalate');
    expect(a.calls[0].message).not.toContain('input "<text>"');
    const b = fakeLLM(['[SBOT_DECISION] {N} cancel "blocked by passbook; use tmux-free path"']);
    expect((await new Judge({ llm: b.llm, nonce }).decide(req({ gate: block }))).output.mode).toBe('cancel-reply');
  });

  it('pass gate cannot be reversed by cancel-reply', async () => {
    const { llm } = fakeLLM(['[SBOT_DECISION] {N} cancel "no"']);
    const r = await new Judge({ llm, nonce }).decide(req({ gate: { effect: 'pass', entry: { id: 'p_1' }, reason: '' } }));
    expect(r.output.mode).toBe('escalate');
    expect((r.output as { why: string }).why).toMatch(/reverse/);
  });

  it('respond restriction, timeout, LLM error, legacy select, empty window → escalate', async () => {
    const cases: Array<[Array<string | null | Error>, Partial<JudgeRequest>]> = [
      [['[SBOT_DECISION] {N} cancel "x"'], { respond: ['input', 'escalate'] }],
      [[null], {}],
      [[new Error('boom')], {}],
      [['[SBOT_DECISION] {N} select 1'], {}],
      [['[SBOT_DECISION] {N} input "1"'], { window: { text: '  ' } }],
    ];
    for (const [replies, over] of cases) {
      const { llm } = fakeLLM(replies);
      expect((await new Judge({ llm, nonce }).decide(req(over))).output.mode).toBe('escalate');
    }
  });
});

describe('config', () => {
  it('defaults and sanitization', () => {
    const d = normalizeJudgeConfig(undefined);
    expect('timeoutMs' in d).toBe(false); // no time limit (2.6.4)
    expect(d.cache.scope).toBe('session');
    expect(modelFor(d, 'confirm')).toEqual(d.model);
    const c = normalizeJudgeConfig({ timeoutMs: -1, model: { env: { 'BAD KEY': 'x', OK: 'y', N: 3 } }, cache: { scope: 'crew' } });
    expect('timeoutMs' in c).toBe(false); // legacy key ignored
    expect(c.model.env).toEqual({ OK: 'y' });
    expect(c.cache.scope).toBe('crew');
  });
});

describe('session JudgeLLM adapter (fake tmux)', () => {
  it('starts the tier session with model env, sends, polls until the nonce answer', async () => {
    const started: string[][] = [];
    const sent: string[] = [];
    let polls = 0;
    const llm = createSessionJudgeLLM(
      {
        exists: () => started.length > 0,
        start: (_s, args) => (started.push(args), true),
        send: (s, m) => (sent.push(s + ':' + m.length), true),
        capture: () => (++polls < 3 ? 'thinking…' : '[SBOT_DECISION] NN input "1"'),
        sleep: async () => {},
      },
      { workspace: '/w', pollMs: 100, startupMs: 0 },
    );
    const out = await llm.ask('msg', { nonce: 'NN', tier: 'confirm', model: { profile: 'sbot', env: { ANTHROPIC_MODEL: 'small' } } });
    expect(out).toContain('input "1"');
    expect(started[0]).toEqual(['start', 'sbot-judge-confirm', '-p', 'sbot', '-w', approverWorkspace(), '-d', '--env-var', 'ANTHROPIC_MODEL=small']);
    expect(sent[0]).toBe('sbot-judge-confirm:3');
  });

  it('no time limit: keeps waiting long past the old 40s, ends on the answer', async () => {
    let t = 0;
    let polls = 0;
    const llm = createSessionJudgeLLM({
      exists: () => true, start: () => true, send: () => true,
      capture: () => (++polls < 500 ? 'thinking…' : '[SBOT_DECISION] x escalate "unsure"'),
      sleep: async (ms) => { t += ms; },
    }, { pollMs: 1000 });
    const out = await llm.ask('m', { nonce: 'x', tier: 'judge', model: {}, stillPending: () => true });
    expect(out).toContain('escalate');
    expect(t).toBeGreaterThan(40000);
    expect(startArgs('s', { cli: 'codex' }, '/w')).toEqual(['start', 's', '-p', 'sbot', '-w', '/w', '-d', '--cli', 'codex']);
  });

  it('approver session gone → aborted approver-gone', async () => {
    let polls = 0;
    const llm = createSessionJudgeLLM({
      exists: () => polls < 3, start: () => true, send: () => true,
      capture: () => (++polls, ''), sleep: async () => {},
    });
    expect(await llm.ask('m', { nonce: 'x', tier: 'judge', model: {} })).toEqual({ aborted: 'approver-gone' });
  });

  it('prompt closed/changed → aborted prompt-changed', async () => {
    let polls = 0;
    const llm = createSessionJudgeLLM({
      exists: () => true, start: () => true, send: () => true,
      capture: () => (++polls, 'thinking…'), sleep: async () => {},
    });
    expect(await llm.ask('m', { nonce: 'x', tier: 'judge', model: {}, stillPending: () => polls < 4 })).toEqual({ aborted: 'prompt-changed' });
  });
});

describe('Judge — waiting ends on approver-gone / prompt-changed, never on time', () => {
  it('approver-gone → escalate "approver session gone"', async () => {
    const llm: JudgeLLM = { async ask() { return { aborted: 'approver-gone' }; } };
    const r = await new Judge({ llm, nonce }).decide(req({}));
    expect(r.output).toEqual({ mode: 'escalate', why: 'approver session gone' });
    expect(r.discarded).toBeUndefined();
  });

  it('prompt-changed → discarded escalate; stillPending is wired to the request', async () => {
    const seen: string[] = [];
    const llm: JudgeLLM = {
      async ask(_m, o) {
        expect(o).not.toHaveProperty('timeoutMs');
        return (await o.stillPending!()) ? 'x' : { aborted: 'prompt-changed' };
      },
    };
    const r = await new Judge({ llm, nonce, stillPending: (q) => (seen.push(q.pending), false) }).decide(req({}));
    expect(r.output.mode).toBe('escalate');
    expect(r.discarded).toBe(true);
    expect(seen.length).toBe(1);
  });

  it('judge prompt tells the bot to decide quickly and escalate when unsure', async () => {
    const { llm, calls } = fakeLLM(['[SBOT_DECISION] {N} escalate "x"']);
    await new Judge({ llm, nonce }).decide(req({}));
    expect(calls[0].message).toMatch(/judge quickly\. If you are not sure, escalate immediately/);
  });

  it('judge prompt tells the bot to escalate long judgments without starting them', async () => {
    const { llm, calls } = fakeLLM(['[SBOT_DECISION] {N} escalate "x"']);
    await new Judge({ llm, nonce }).decide(req({}));
    const msg = calls[0].message.replace(/\s+/g, ' ');
    expect(msg).toContain('Decide directly only what you can judge quickly from the window and the gate.');
    expect(msg).toContain('reading files, investigation, or several checking steps');
    expect(msg).toContain('more than a minute, do not start judging: escalate immediately (the manager handles it).');
    // CLI-neutral wording: no tool or CLI names in the guidelines.
    expect(JUDGE_GUIDELINES).not.toMatch(/Claude|Codex|Gemini|Bash\(|Read\(/);
  });

  it('JUDGE_GUIDELINES and docs/judge-prompt.md carry the same long-judgment rule', () => {
    const docs = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'judge-prompt.md'), 'utf8');
    const rule = 'Decide directly only what you can judge quickly from the window and the gate. If judging would need reading files, investigation, or several checking steps, or would likely take more than a minute, do not start judging: escalate immediately (the manager handles it).';
    expect(JUDGE_GUIDELINES.replace(/\s+/g, ' ')).toContain(rule);
    expect(docs).toContain(rule);
  });
});
