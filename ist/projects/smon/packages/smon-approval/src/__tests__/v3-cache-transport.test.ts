import { describe, it, expect, vi } from 'vitest'
import { promptCacheSignature, extractWindow } from '../promptWindow.js'
import { buildJudgeRequest } from '../pendingMessage.js'
import { Responder, type ResponderTransport } from '../responder.js'

// Owner decision v3 (decision-passbook-v3-1009):
//  (2) judge answer cache: signature = whole window incl. option text, only the
//      command masked; gate pass only; a window whose option ORDER or WORDING
//      changed must miss.
//  (3) Responder transport = imessenger send --into-prompt [--no-enter] /
//      imessenger cancel; without --into-prompt → escalate.

const dialog = (cmd: string, opts: string[], reason = 'Contains simple_expansion') => [
  ' Bash command',
  `   ${cmd}`,
  '   Run the tests',
  '',
  ` ${reason}`,
  '',
  ' Do you want to proceed?',
  ...opts.map((o, i) => `${i === 0 ? ' ❯' : '  '} ${i + 1}. ${o}`),
  '',
  ' Esc to cancel · Tab to amend',
].join('\n')
const OPTS = ['Yes', "Yes, and don't ask again for: npm test:*", 'No']

describe('promptCacheSignature', () => {
  it('same dialog, different command → same signature (reuse; the option that echoes the command is masked too)', () => {
    const opts = (c: string) => ['Yes', `Yes, and don't ask again for: ${c}:*`, 'No']
    expect(promptCacheSignature(dialog('npm test', opts('npm test')), 'npm test'))
      .toBe(promptCacheSignature(dialog('git status', opts('git status')), 'git status'))
  })
  it('option ORDER changed → miss', () => {
    const swapped = [OPTS[2], OPTS[0], OPTS[1]]
    expect(promptCacheSignature(dialog('npm test', swapped), 'npm test'))
      .not.toBe(promptCacheSignature(dialog('npm test', OPTS), 'npm test'))
  })
  it('option WORDING changed → miss', () => {
    const reworded = ['Yes', 'Yes, allow all edits during this session', 'No']
    expect(promptCacheSignature(dialog('npm test', reworded), 'npm test'))
      .not.toBe(promptCacheSignature(dialog('npm test', OPTS), 'npm test'))
  })
  it('reason phrase changed → miss', () => {
    expect(promptCacheSignature(dialog('npm test', OPTS, 'Contains command_substitution'), 'npm test'))
      .not.toBe(promptCacheSignature(dialog('npm test', OPTS), 'npm test'))
  })
  it('command wrapped across lines / box glyphs is still masked', () => {
    const long = 'npm run test -- --reporter verbose --coverage'
    const wrapped = dialog(long, OPTS).replace(long, 'npm run test -- --reporter\n   │ verbose --coverage')
    expect(promptCacheSignature(wrapped, long)).toBe(promptCacheSignature(dialog('ls', OPTS), 'ls'))
  })
  it('command not found in the window → unmasked (no cross-command reuse)', () => {
    expect(promptCacheSignature(dialog('npm test', OPTS), 'something else'))
      .not.toBe(promptCacheSignature(dialog('git status', OPTS), 'something else'))
  })
})

describe('buildJudgeRequest: cache key only for gate pass', () => {
  const window = extractWindow(null, dialog('npm test', OPTS))
  const base = { pending: 'pd_1', session: 'w', window, command: 'npm test' }
  it('pass → command-masked cache signature', () => {
    const r = buildJudgeRequest({ ...base, gate: { effect: 'pass', entry: { id: 'p_npm' }, reason: 'tierD:passbook:p_npm' } })
    expect(r.window.hash).toBe(promptCacheSignature(window.full, 'npm test'))
  })
  it.each(['none', 'hold', 'block'] as const)('%s → per-pending key that never hits', (effect) => {
    const r = buildJudgeRequest({ ...base, gate: { effect, entry: null, reason: 'x' } })
    expect(r.window.hash).toBe('nocache:pd_1')
  })
})

describe('Responder transport (v3)', () => {
  const screen = dialog('npm test', OPTS)
  const window = extractWindow(null, screen)
  const mk = (supports: boolean | undefined): ResponderTransport & { calls: unknown[] } => {
    const t = {
      calls: [] as unknown[],
      send: vi.fn((s: string, text: string, enter: boolean, mode?: string) => { t.calls.push(['send', s, text, enter, mode]); return true }),
      cancel: vi.fn((s: string) => { t.calls.push(['cancel', s]); return true }),
      capture: vi.fn(() => screen),
      ...(supports === undefined ? {} : { supportsPromptInput: () => supports }),
    }
    return t
  }

  it('answer → send in prompt mode with the judge enter flag', async () => {
    const t = mk(true)
    const r = await new Responder({ transport: t }).respond({ session: 'w', pending: 'pd_1', window, output: { mode: 'input', text: '1', enter: false } })
    expect(r.ok).toBe(true)
    expect(t.calls).toEqual([['send', 'w', '1', false, 'prompt']])
  })

  it('--into-prompt not available → escalate, nothing typed', async () => {
    const t = mk(false)
    const r = await new Responder({ transport: t }).respond({ session: 'w', pending: 'pd_1', window, output: { mode: 'input', text: '1', enter: false } })
    expect(r).toMatchObject({ ok: false, action: 'escalate' })
    expect((r as { why: string }).why).toContain('--into-prompt')
    expect(t.calls).toEqual([])
  })

  it('[B] cancel + reply: the reply goes as a normal message (prompt is gone)', async () => {
    let n = 0
    const t = mk(false) // --into-prompt is not needed for cancel + message
    t.capture = vi.fn(() => (n++ === 0 ? screen : '● cancelled\n> '))
    const r = await new Responder({ transport: t, sleep: async () => {} })
      .respond({ session: 'w', pending: 'pd_1', window, output: { mode: 'cancel-reply', reply: 'use npm run test:unit instead' } })
    expect(r.ok).toBe(true)
    expect(t.calls).toEqual([['cancel', 'w'], ['send', 'w', 'use npm run test:unit instead', true, 'message']])
  })
})
