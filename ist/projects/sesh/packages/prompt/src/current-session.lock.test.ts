/**
 * tmux-dip lock: which session id each sesh-prompt entry point resolves to when the caller omits
 * it. Written BEFORE moving off the deprecated sync getCurrentSessionId (sesh-core) and green on
 * both sides: every call is awaited (a no-op on the legacy sync API). Both identity functions are
 * mocked to the same answer, so the lock is about WHERE the default is used, not how it is found
 * (that is sesh-core's identity lock).
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { removeTmp, resetTmp } from '../test/tmp';

const TMP_PREFIX = 'sesh-prompt-cur-';
const TEST_DIR = await vi.hoisted(async () => (await import('../test/tmp')).makeTmp('sesh-prompt-cur-'));
const ident = vi.hoisted(() => ({ current: 'cur' }));

vi.mock('@ist/sesh-core', () => ({
  getGlobalPromptsDir: () => path.join(TEST_DIR, 'global'),
  getProfilePromptsDir: (p: string) => path.join(TEST_DIR, 'profiles', p),
  getSessionPromptsDir: (s: string) => path.join(TEST_DIR, 'sessions', s),
  getPromptPath: (name: string, scope: string, scopeId?: string) => {
    if (scope === 'global') return path.join(TEST_DIR, 'global', `${name}.md`);
    if (!scopeId) throw new Error(`${scope} ID required`);
    return path.join(TEST_DIR, scope === 'profile' ? 'profiles' : 'sessions', scopeId, `${name}.md`);
  },
  getCurrentSessionId: () => ident.current,
  getCurrentSessionIdAsync: async () => ident.current,
  getCurrentProfile: () => undefined,
  ok: <T>(data: T) => ({ success: true as const, data }),
  err: (error: string) => ({ success: false as const, error }),
}));
vi.mock('@ist/sesh-session', () => ({
  getSession: (id: string) => ({ name: id, workspace: `/ws/${id}`, variables: { who: id } }),
}));

import {
  listPrompts,
  getPromptWithFallback,
  getConfigVariables,
  listAllPrompts,
  getPromptWithVariables,
} from './prompt';
import { handlePrompt } from './commands';

function put(scopeDir: string, name: string, body: string) {
  const f = path.join(TEST_DIR, scopeDir, `${name}.md`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `---\ndescription: d\n---\n${body}\n`);
}

let out: string[] = [];
vi.spyOn(console, 'log').mockImplementation((m: string) => void out.push(m));
vi.spyOn(console, 'error').mockImplementation(() => {});

describe('current-session default (lock)', () => {
  beforeEach(() => {
    resetTmp(TEST_DIR, TMP_PREFIX);
    ident.current = 'cur';
    out = [];
    put('sessions/cur', 'p', 'cur says {{who}}');
    put('sessions/given', 'p', 'given says {{who}}');
    put('sessions/default', 'p', 'default says {{who}}');
    put('global', 'g', 'global');
  });
  afterAll(() => removeTmp(TEST_DIR, TMP_PREFIX));

  it('listPrompts(session): omitted → current, explicit wins', async () => {
    expect(await listPrompts('session')).toEqual(['p']);
    fs.unlinkSync(path.join(TEST_DIR, 'sessions', 'cur', 'p.md')); // a file inside our own mkdtemp dir
    expect(await listPrompts('session')).toEqual([]);
    expect(await listPrompts('session', 'given')).toEqual(['p']);
    expect(await listPrompts('global')).toEqual(['g']);
  });

  it('getPromptWithFallback: session step uses current when omitted', async () => {
    expect((await getPromptWithFallback('p'))?.content).toBe('cur says {{who}}');
    expect((await getPromptWithFallback('p', 'given'))?.content).toBe('given says {{who}}');
    expect((await getPromptWithFallback('g'))?.content).toBe('global');
  });

  it('getConfigVariables: omitted → current session config', async () => {
    expect(await getConfigVariables()).toEqual({ workspace: '/ws/cur', who: 'cur' });
    expect(await getConfigVariables('given')).toEqual({ workspace: '/ws/given', who: 'given' });
  });

  it('listAllPrompts: session entries tagged with the current id', async () => {
    expect(await listAllPrompts()).toEqual([
      { name: 'p', scope: 'session', scopeId: 'cur' },
      { name: 'g', scope: 'global' },
    ]);
  });

  it('getPromptWithVariables: prompt AND variables from current', async () => {
    expect(await getPromptWithVariables('p')).toBe('cur says cur');
    expect(await getPromptWithVariables('p', 'given')).toBe('given says given');
  });

  it("identity 'default' (core fallback) is used like any other id", async () => {
    ident.current = 'default';
    expect(await getPromptWithVariables('p')).toBe('default says default');
  });

  it('handlePrompt: --scope session without --session lists current; show falls back via current', async () => {
    expect(await handlePrompt('list', undefined, { scope: 'session', raw: false, verbose: false })).toBe(0);
    expect(out).toEqual(['p (session)']);
    out = [];
    expect(await handlePrompt('show', 'p', { raw: false, verbose: false })).toBe(0);
    expect(out).toEqual(['# p', 'Description: d', '---', 'cur says cur']);
    out = [];
    expect(await handlePrompt('list', undefined, { raw: false, verbose: true })).toBe(0);
    expect(out).toEqual(['p (session)', 'g (global)']);
  });
});
