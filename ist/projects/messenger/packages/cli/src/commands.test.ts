import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { eventLog } from '@ist/basic-messenger'
import { detectDialog, claudeBox } from '@ist/send-retry'
import { LockTimeout } from './inputLock.js'

/** lock() calls / releases of the fake deps (reset per test) */
let locks: { session: string; timeoutMs: number; cmd: string }[] = []
let released: string[] = []
beforeEach(() => { locks = []; released = [] })
import { runCommand, buildCtx, resolveCaller, sha12Of, lockTimeoutMs, type CommandDeps, type InputCommand, type SendRetryResult, type SubmitResult } from './commands.js'
import type { KeyDeps } from './keyCommand.js'
import { dialogFingerprint } from './dialogRecheck.js'
import { targetSig } from './dialogParse.js'
import { PUBLISH_DIALOG, OTHER_DIALOG, WIN_TRUST_NO } from './screens.test.fixture.js'
import type { Identity, StableAllow } from './escalationGate.js'

// ── Log helpers ─────────────────────────────────────────────────────────────

let dir: string
const saved: Record<string, string | undefined> = {}
const ENV_KEYS = ['IST_MESSENGER_EVENTLOG', 'IST_MESSENGER_EVENTLOG_DIR', 'IST_MESSENGER_FROM', 'IST_MESSENGER_CALLER', 'TMUX']

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  dir = mkdtempSync(join(tmpdir(), 'ist-msg-cli-cmd-'))
  process.env.IST_MESSENGER_EVENTLOG = '1'
  process.env.IST_MESSENGER_EVENTLOG_DIR = dir
  delete process.env.IST_MESSENGER_FROM
  delete process.env.IST_MESSENGER_CALLER
  delete process.env.TMUX // no tmux-based `from` in tests
})
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  rmSync(dir, { recursive: true, force: true })
})

function lines(): Record<string, unknown>[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readFileSync(join(dir, f), 'utf-8').split('\n').filter(Boolean))
    .map((l) => JSON.parse(l))
}

function only(): Record<string, unknown> {
  const l = lines()
  expect(l).toHaveLength(1)
  return l[0]
}

// ── Fake deps ───────────────────────────────────────────────────────────────

const DIALOG = '  Do you want to proceed?\n  ❯ 1. Yes\n    2. No\n'

interface Fake {
  deps: CommandDeps
  sent: string[]
  out: string[]
  err: string[]
}

/**
 * opts.screens: what deps.capture returns, call by call (the last one repeats). Calls 1-2 are the
 * stable start screen (two equal captures, before the guard), calls 3-4 the re-check right before
 * the keys.
 */
function fake(over: Partial<CommandDeps> = {}, opts: { screen?: string; screens?: string[]; stdin?: string } = {}): Fake {
  const screens = opts.screens ?? [opts.screen ?? DIALOG]
  let captures = 0
  const sent: string[] = []
  const out: string[] = []
  const err: string[] = []
  // basic's tmux input primitives account themselves into the active scope
  const cur = () => eventLog.current()
  // one screen sequence for the guard captures and runKeys' checks before the confirming key
  const next = () => screens[Math.min(captures++, screens.length - 1)]
  const keyDeps = (): KeyDeps => ({
    pressKey: async (k) => { sent.push(`key:${k}`) },
    typeText: async (t) => { sent.push(`text:${t}`) },
    capture: async () => next(),
    sleep: async () => {},
  })
  const deps: CommandDeps = {
    resolve: async (t) => (t === 'gone' ? null : { name: t, tmuxSession: t.startsWith('ist--') ? t : `ist--${t}` }),
    submitIfBox: async () => ({ outcome: 'submitted', boxState: 'ours', enterPressed: true, stage: 'verified', method: 'observed', dialog: false }),
    readStdin: async () => opts.stdin ?? '',
    sessionCli: () => null,
    readFile: async (p) => { if (p === '/msg.txt') return 'from a file\nline 2\n'; throw new Error('ENOENT: no such file') },
    isSessionWaiting: async () => ({ waiting: true, source: 'screen' }),
    sendWithRetry: async () => ({ success: true, attempts: 1, verified: true }),
    // basic's sendEscape accounts itself (cancel.ts)
    cancelOnly: async (_s, o) => { for (let i = 0; i < o.escapeCount; i++) cur()?.addKeys('Escape'); return { success: true } },
    tmux: {
      sendKeys: async (_s, t) => { cur()?.addText(t); cur()?.addKeys('Enter'); sent.push(`keys:${t}`) },
      sendText: async (_s, t) => { cur()?.addText(t); sent.push(`text:${t}`) },
      sendKey: async (_s, k) => { cur()?.addKeys(k); sent.push(`key:${k}`) },
      sendEnter: async () => { cur()?.addKeys('Enter'); sent.push('key:Enter') },
    },
    keyDeps,
    capture: async () => next(),
    detectDialog,
    boxText: (pane) => claudeBox(pane)?.text ?? null,
    sleep: async () => {},
    lock: async (s, o) => {
      locks.push({ session: s, ...o })
      return { path: `/locks/${s}.lock`, waitMs: 0, release: () => { released.push(s) } }
    },
    // smon running, nothing escalated (gate tests: commandsGate.test.ts)
    gate: {
      live: () => ({ status: 'fresh', sessions: [] }),
      identity: async () => ({ kind: 'unknown', session: null, src: null }),
      config: async () => null,
      consume: async () => ({ ok: true }),
      now: () => 1_000,
    },
    callerSources: { env: {}, parentGuess: () => null },
    cliVer: '9.9.9',
    scope: (ctx, fn) => eventLog.scope(ctx as never, fn),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...over,
  }
  return { deps, sent, out, err }
}

const notWaiting = async () => ({ waiting: false, source: 'screen' })

async function run(cmd: InputCommand, args: string[], f = fake()) {
  const code = await runCommand(cmd, args, f.deps)
  return { code, line: only(), f }
}

// ── send ────────────────────────────────────────────────────────────────────

describe('send', () => {
  const sendDeps = (over: Partial<CommandDeps> = {}) => fake({ isSessionWaiting: notWaiting, ...over })

  // send-retry 0.4.0 result shapes
  const OBS = { success: true, method: 'observed', echoSeen: true, ready: true, readyWaitMs: 40, repasteCount: 0 } as const
  const submitted = (enterRetries = 0) => ({ ...OBS, attempts: 1 + enterRetries, verified: true, delivered: true, outcome: 'submitted', enterRetries } as const)
  const withResult = (r: SendRetryResult) => sendDeps({ sendWithRetry: async () => r })

  it('observed + submitted → stage verified, all delivery fields copied', async () => {
    const { code, line, f } = await run('send', ['w', 'hello', 'there'], withResult(submitted()))
    expect(code).toBe(0)
    expect(f.out).toEqual(['Sent to w'])
    expect(line).toMatchObject({
      v: 1, event: 'send', via: 'cli', cliVer: '9.9.9', to: 'w', toTmux: 'ist--w', ok: true,
      stage: 'verified', attempts: 1, holds: 0, dialog: false,
      method: 'observed', outcome: 'submitted', delivered: true, enterRetries: 0,
      ready: true, readyWaitMs: 40, echoSeen: true,
      len: 'hello there'.length, keys: ['Enter'],
    })
    expect(line).not.toHaveProperty('reason')
    expect(line).not.toHaveProperty('verifyChecks')
    expect(line.sha12).toMatch(/^[0-9a-f]{12}$/)
  })

  it('submitted after re-Enters → attempts = send-retry attempts, one Enter per attempt', async () => {
    const { code, line } = await run('send', ['w', 'hi'], withResult(submitted(2)))
    expect(code).toBe(0)
    expect(line).toMatchObject({ ok: true, stage: 'verified', attempts: 3, enterRetries: 2, keys: ['Enter', 'Enter', 'Enter'] })
  })

  it('stuck → exit 3, warning instead of "Sent to", reason stuck, stage typed', async () => {
    const { code, line, f } = await run('send', ['w', 'hi'], withResult({
      ...OBS, attempts: 3, verified: false, delivered: false, outcome: 'stuck', enterRetries: 2,
    }))
    expect(code).toBe(3)
    expect(f.out).toEqual([])
    expect(f.err.join('\n')).toContain('Not delivered to w: the message is still in the input box')
    expect(f.err.join('\n')).toContain('imessenger submit w --text-stdin')
    expect(f.err.join('\n')).not.toContain('--force')
    expect(line).toMatchObject({ ok: false, reason: 'stuck', stage: 'typed', delivered: false, outcome: 'stuck', attempts: 3, keys: ['Enter', 'Enter', 'Enter'] })
  })

  it('lost (never echoed, re-pasted once, no Enter) → exit 3, reason lost, stage typed', async () => {
    const { code, line, f } = await run('send', ['w', 'hi'], withResult({
      ...OBS, attempts: 0, verified: false, delivered: false, outcome: 'lost', reason: 'no-echo',
      enterRetries: 0, echoSeen: false, repasteCount: 1,
    }))
    expect(code).toBe(3)
    expect(f.err.join('\n')).toContain('never appeared in the input box')
    expect(line).toMatchObject({ ok: false, reason: 'lost', stage: 'typed', echoSeen: false, repasteCount: 1, len: 4 })
    expect(line).not.toHaveProperty('keys')
  })

  it('lost after Enter → exit 3, reason lost, stage sent', async () => {
    const { code, line } = await run('send', ['w', 'hi'], withResult({
      ...OBS, attempts: 1, verified: false, delivered: false, outcome: 'lost', enterRetries: 0,
    }))
    expect(code).toBe(3)
    expect(line).toMatchObject({ ok: false, reason: 'lost', stage: 'sent', keys: ['Enter'] })
  })

  it('dialog open (seen by send-retry) → exit 3, reason dialog-open, nothing typed', async () => {
    const { code, line, f } = await run('send', ['w', 'hi'], withResult({
      ...OBS, attempts: 0, verified: false, delivered: false, outcome: 'lost', reason: 'dialog-open', enterRetries: 0, echoSeen: false,
    }))
    expect(code).toBe(3)
    expect(f.err.join('\n')).toContain('a dialog is open')
    expect(line).toMatchObject({ ok: false, reason: 'dialog-open', attempts: 0 })
    expect(line).not.toHaveProperty('stage')
    expect(line).not.toHaveProperty('len')
    expect(line).not.toHaveProperty('keys')
  })

  it("legacy → stage sent (never verified, even if the pane diff says so), exit 0", async () => {
    const { code, line } = await run('send', ['w', 'hi'], withResult({
      success: true, attempts: 3, verified: true, delivered: null, outcome: 'unknown', method: 'legacy', enterRetries: 0, ready: null, readyWaitMs: null,
    }))
    expect(code).toBe(0)
    expect(line).toMatchObject({ ok: true, stage: 'sent', method: 'legacy', delivered: null, attempts: 3, keys: ['Enter'] })
  })

  it('--skip-verify (method none) → stage sent, exit 0', async () => {
    const calls: unknown[] = []
    const { code, line } = await run('send', ['w', 'hi', '--skip-verify'], sendDeps({
      sendWithRetry: async (...a) => {
        calls.push(a[2])
        return { ...OBS, attempts: 1, verified: false, delivered: null, outcome: 'unknown', method: 'none', enterRetries: 0 }
      },
    }))
    expect(code).toBe(0)
    expect(calls).toEqual([{ skipVerify: true }])
    expect(line).toMatchObject({ ok: true, stage: 'sent', method: 'none', delivered: null, attempts: 1, holds: 0, keys: ['Enter'] })
  })

  it('queued (target busy) → exit 0, "Queued at", stage sent (never verified), delivered true, busy', async () => {
    const { code, line, f } = await run('send', ['w', 'hi'], withResult({
      ...OBS, attempts: 1, verified: false, delivered: true, outcome: 'queued', enterRetries: 0, busy: true,
    }))
    expect(code).toBe(0)
    expect(f.out).toEqual(['Queued at w (target busy)'])
    expect(line).toMatchObject({ ok: true, stage: 'sent', outcome: 'queued', delivered: true, busy: true, keys: ['Enter'] })
  })

  it('observed but outcome unknown → stage sent, exit 0', async () => {
    const { code, line } = await run('send', ['w', 'hi'], withResult({ ...OBS, attempts: 1, verified: false, delivered: null, outcome: 'unknown', enterRetries: 0 }))
    expect(code).toBe(0)
    expect(line).toMatchObject({ ok: true, stage: 'sent', delivered: null })
  })

  it('a pre-0.4 result (no method) is treated as legacy', async () => {
    const { code, line } = await run('send', ['w', 'hi'], withResult({ success: true, attempts: 1, verified: true }))
    expect(code).toBe(0)
    expect(line).toMatchObject({ ok: true, stage: 'sent', method: 'legacy', outcome: 'unknown', delivered: null })
  })

  it('target waiting on a dialog → exit 5, guard-blocked, nothing typed', async () => {
    const send: unknown[] = []
    const { code, line } = await run('send', ['w', 'hi'], fake({ sendWithRetry: async () => { send.push(1); return { success: true } } }))
    expect(code).toBe(5)
    expect(send).toEqual([])
    expect(line).toMatchObject({ ok: false, reason: 'guard-blocked', dialog: true, attempts: 0, holds: 0 })
    expect(line).not.toHaveProperty('stage')
    expect(line).not.toHaveProperty('len')
  })

  it('unknown session → exit 1, no-session', async () => {
    const { code, line } = await run('send', ['gone', 'hi'], sendDeps())
    expect(code).toBe(1)
    expect(line).toMatchObject({ ok: false, reason: 'no-session', to: 'gone', attempts: 0, holds: 0 })
  })

  it('send-retry reports a vanished session → no-session', async () => {
    const { code, line } = await run('send', ['w', 'hi'], sendDeps({ sendWithRetry: async () => ({ success: false, attempts: 0, error: 'Session "ist--w" does not exist' }) }))
    expect(code).toBe(1)
    expect(line).toMatchObject({ ok: false, reason: 'no-session' })
    expect(line).not.toHaveProperty('len')
  })

  it('bad args → exit 1, bad-args, target and --from still recorded', async () => {
    const { code, line } = await run('send', ['w', 'hi', '--no-wait', '--from', 'mgr'], sendDeps())
    expect(code).toBe(1)
    expect(line).toMatchObject({ ok: false, reason: 'bad-args', to: 'w', from: 'mgr', fromSrc: 'flag', attempts: 0, holds: 0 })
  })

  it('exception → exit 1, error:<summary>', async () => {
    const { code, line, f } = await run('send', ['w', 'hi'], sendDeps({ sendWithRetry: async () => { throw new Error('tmux died\nmore') } }))
    expect(code).toBe(1)
    expect(line).toMatchObject({ ok: false, reason: 'error:tmux died' })
    expect(f.err.join('\n')).toContain('tmux died')
  })

  it('--kind → kind on the line, no auto tag', async () => {
    const { line } = await run('send', ['w', '[smon] ESCALATE x', '--kind', 'escalation'], sendDeps())
    expect(line.kind).toBe('escalation')
    expect(line).not.toHaveProperty('tag')
  })

  it('without --kind the lib derives the tag', async () => {
    const { line } = await run('send', ['w', '[smon] ESCALATE x'], sendDeps())
    expect(line.tag).toBe('smon:escalate')
  })
})

// ── submit ──────────────────────────────────────────────────────────────────

describe('submit', () => {
  const TEXT = '[smon] REMIND please continue\nline 2'
  const sub = (r: Partial<SubmitResult> | null, over: Partial<CommandDeps> = {}, stdin = TEXT) => {
    const calls: [string, string][] = []
    const f = fake({
      isSessionWaiting: notWaiting,
      submitIfBox: async (s, t) => {
        calls.push([s, t])
        return { outcome: 'submitted', boxState: 'ours', enterPressed: true, stage: 'verified', method: 'observed', dialog: false, ...r } as SubmitResult
      },
      ...over,
    }, { stdin })
    return { f, calls }
  }

  it('submitted → exit 0, keys [Enter], len/sha12 of the stdin text, stage verified', async () => {
    const { f, calls } = sub({})
    const { code, line } = await run('submit', ['w', '--text-stdin', '--caller', 'smon'], f)
    expect(code).toBe(0)
    expect(calls).toEqual([['ist--w', TEXT]])
    expect(f.out).toEqual(['Submitted to w'])
    expect(line).toMatchObject({
      event: 'submit', via: 'cli', ok: true, to: 'w', caller: 'smon', callerSrc: 'flag',
      outcome: 'submitted', boxState: 'ours', stage: 'verified', dialog: false, keys: ['Enter'],
      len: TEXT.length, sha12: sha12Of(TEXT), tag: 'smon:remind',
    })
    expect(line).not.toHaveProperty('reason')
  })

  it('stuck → exit 3, reason stuck, stage typed, keys [Enter]', async () => {
    const { code, line, f } = await run('submit', ['w', '--text-stdin'], sub({ outcome: 'stuck', stage: 'typed' }).f)
    expect(code).toBe(3)
    expect(f.err.join('\n')).toContain('still in the input box')
    expect(line).toMatchObject({ ok: false, reason: 'stuck', outcome: 'stuck', stage: 'typed', keys: ['Enter'] })
  })

  it.each(['empty', 'other', 'extra'] as const)('box %s → exit 9 box-mismatch, keys [] (no Enter)', async (boxState) => {
    const { code, line } = await run('submit', ['w', '--text-stdin'], sub({ outcome: 'mismatch', boxState, enterPressed: false, stage: undefined }).f)
    expect(code).toBe(9)
    expect(line).toMatchObject({ ok: false, reason: 'box-mismatch', outcome: 'mismatch', boxState, keys: [] })
    expect(line).not.toHaveProperty('stage')
  })

  it('dialog seen by submitIfBox → exit 5 dialog-open, no Enter', async () => {
    const { code, line } = await run('submit', ['w', '--text-stdin'], sub({ outcome: 'dialog', enterPressed: false, dialog: true, boxState: undefined, stage: undefined }).f)
    expect(code).toBe(5)
    expect(line).toMatchObject({ ok: false, reason: 'dialog-open', outcome: 'dialog', dialog: true, keys: [] })
  })

  it('dialog seen by the CLI guard → exit 5, submitIfBox not called', async () => {
    const { f, calls } = sub({}, { isSessionWaiting: async () => ({ waiting: true, source: 'server' }) })
    const { code, line } = await run('submit', ['w', '--text-stdin'], f)
    expect(code).toBe(5)
    expect(calls).toEqual([])
    expect(line).toMatchObject({ ok: false, reason: 'dialog-open', dialog: true, keys: [] })
  })

  it('queued (already in the busy target\'s queue) → exit 0, "Queued at", stage sent, no Enter', async () => {
    const { code, line, f } = await run('submit', ['w', '--text-stdin'], sub({ outcome: 'queued', boxState: 'queued', enterPressed: false, stage: 'sent', busy: true }).f)
    expect(code).toBe(0)
    expect(f.out).toEqual(['Queued at w (target busy)'])
    expect(line).toMatchObject({ ok: true, outcome: 'queued', boxState: 'queued', stage: 'sent', busy: true, keys: [] })
  })

  it('queued after our Enter (target turned busy) → exit 0, keys [Enter]', async () => {
    const { code, line } = await run('submit', ['w', '--text-stdin'], sub({ outcome: 'queued', boxState: 'ours', enterPressed: true, stage: 'sent', busy: true }).f)
    expect(code).toBe(0)
    expect(line).toMatchObject({ ok: true, outcome: 'queued', keys: ['Enter'] })
  })

  it('session gone at check time (unobservable + reason no-session) → exit 1 no-session', async () => {
    const { code, line, f } = await run('submit', ['w', '--text-stdin', '--json'], sub({ outcome: 'unobservable', reason: 'no-session', enterPressed: false, boxState: undefined, stage: undefined }).f)
    expect(code).toBe(1)
    expect(line).toMatchObject({ ok: false, reason: 'no-session', keys: [] })
    expect(JSON.parse(f.out[0])).toMatchObject({ outcome: 'unobservable', exit: 1, reason: 'no-session' })
  })

  it('unobservable → exit 1, reason unobservable', async () => {
    const { code, line } = await run('submit', ['w', '--text-stdin'], sub({ outcome: 'unobservable', enterPressed: false, boxState: undefined, stage: undefined }).f)
    expect(code).toBe(1)
    expect(line).toMatchObject({ ok: false, reason: 'unobservable', keys: [] })
  })

  it('no --text-stdin → bad-args, stdin not read', async () => {
    let read = 0
    const { f } = sub({}, { readStdin: async () => { read++; return TEXT } })
    const { code, line } = await run('submit', ['w'], f)
    expect(code).toBe(1)
    expect(read).toBe(0)
    expect(line).toMatchObject({ ok: false, reason: 'bad-args', to: 'w' })
  })

  it('empty stdin → bad-args', async () => {
    const { code, line } = await run('submit', ['w', '--text-stdin'], sub({}, {}, '').f)
    expect(code).toBe(1)
    expect(line).toMatchObject({ ok: false, reason: 'bad-args' })
  })

  it('--sha12 matches → submitted; mismatch → exit 1 sha-mismatch, nothing pressed', async () => {
    expect(await runCommand('submit', ['w', '--text-stdin', '--sha12', sha12Of(TEXT)], sub({}).f.deps)).toBe(0)
    const { f, calls } = sub({})
    const code = await runCommand('submit', ['w', '--text-stdin', '--sha12', '000000000000'], f.deps)
    expect(code).toBe(1)
    expect(calls).toEqual([])
    const l = lines().at(-1)!
    expect(l).toMatchObject({ ok: false, reason: 'sha-mismatch', keys: [], sha12: sha12Of(TEXT) })
    expect(lines()).toHaveLength(2)
  })

  it('--sha12 not 12 hex → bad-args', async () => {
    const { code, line } = await run('submit', ['w', '--text-stdin', '--sha12', 'xyz'], sub({}).f)
    expect(code).toBe(1)
    expect(line.reason).toBe('bad-args')
  })

  it('no session → exit 1 no-session', async () => {
    const { code, line } = await run('submit', ['gone', '--text-stdin'], sub({}).f)
    expect(code).toBe(1)
    expect(line).toMatchObject({ ok: false, reason: 'no-session' })
  })

  it('--json → exactly one JSON line on stdout, for every outcome', async () => {
    const cases: [Partial<SubmitResult> | null, string[], Record<string, unknown>][] = [
      [{}, ['w'], { outcome: 'submitted', boxState: 'ours', stage: 'verified', exit: 0, reason: null }],
      [{ outcome: 'mismatch', boxState: 'extra', enterPressed: false, stage: undefined }, ['w'], { outcome: 'mismatch', boxState: 'extra', stage: null, exit: 9, reason: 'box-mismatch' }],
      [{ outcome: 'stuck', stage: 'typed' }, ['w'], { outcome: 'stuck', boxState: 'ours', stage: 'typed', exit: 3, reason: 'stuck' }],
      [{}, ['gone'], { outcome: null, boxState: null, stage: null, exit: 1, reason: 'no-session' }],
    ]
    for (const [r, target, want] of cases) {
      const { f } = sub(r)
      await runCommand('submit', [...target, '--text-stdin', '--json'], f.deps)
      expect(f.out).toHaveLength(1)
      expect(JSON.parse(f.out[0])).toEqual(want)
    }
    // bad args: JSON too
    const { f } = sub({})
    await runCommand('submit', ['w', '--json'], f.deps)
    expect(JSON.parse(f.out[0])).toEqual({ outcome: null, boxState: null, stage: null, exit: 1, reason: 'bad-args' })
  })

  it('submitIfBox throws → exit 1 error:<summary>, one line, JSON still printed', async () => {
    const { f } = sub({}, { submitIfBox: async () => { throw new Error('capture failed') } })
    const code = await runCommand('submit', ['w', '--text-stdin', '--json'], f.deps)
    expect(code).toBe(1)
    expect(JSON.parse(f.out[0])).toMatchObject({ exit: 1, reason: 'error:capture failed' })
    expect(only()).toMatchObject({ ok: false, reason: 'error:capture failed' })
  })
})

// ── cancel ──────────────────────────────────────────────────────────────────

describe('cancel', () => {
  it('ok → keys Escape ×2, escapeCount passed explicitly', async () => {
    const calls: unknown[] = []
    const { code, line } = await run('cancel', ['w'], fake({ cancelOnly: async (_s, o) => { calls.push(o); eventLog.current()?.addKeys('Escape', 'Escape'); return { success: true } } }))
    expect(code).toBe(0)
    expect(calls).toEqual([{ escapeCount: 2 }])
    expect(line).toMatchObject({ event: 'cancel', ok: true, keys: ['Escape', 'Escape'] })
    expect(line).not.toHaveProperty('stage')
  })

  it('failure before any Escape → keys omitted, reason', async () => {
    const { code, line } = await run('cancel', ['w'], fake({ cancelOnly: async () => ({ success: false, error: 'boom' }) }))
    expect(code).toBe(1)
    expect(line).toMatchObject({ ok: false, reason: 'error:boom' })
    expect(line).not.toHaveProperty('keys')
  })

  it('a message argument → bad-args', async () => {
    const { code, line } = await run('cancel', ['w', 'msg'])
    expect(code).toBe(1)
    expect(line).toMatchObject({ ok: false, reason: 'bad-args', to: 'w' })
  })
})

// ── key ─────────────────────────────────────────────────────────────────────

describe('key', () => {
  it('dialog open, expect matched → keys + literal text accounted, dialog true', async () => {
    const { code, line, f } = await run('key', ['w', 'Down', 'Enter', '--expect', 'Yes'])
    expect(code).toBe(0)
    expect(f.sent).toEqual(['key:Down', 'key:Enter'])
    expect(line).toMatchObject({ event: 'key', ok: true, dialog: true, expect: 'Yes', expectMatched: true, keys: ['Down', 'Enter'] })
    expect(line).not.toHaveProperty('stage')
  })

  it('literal tokens are text (len), not keys', async () => {
    const { line } = await run('key', ['w', 'y'])
    expect(line).toMatchObject({ ok: true, len: 1 })
    expect(line).not.toHaveProperty('keys')
    expect(line).not.toHaveProperty('expect')
  })

  it('expect mismatch → exit 8, expectMatched false, confirming key not accounted', async () => {
    const { code, line } = await run('key', ['w', 'Down', 'Enter', '--expect', 'No way'])
    expect(code).toBe(8)
    expect(line).toMatchObject({ ok: false, reason: 'expect-mismatch', expect: 'No way', expectMatched: false, keys: ['Down'] })
  })

  it('no dialog → exit 7, no-dialog, dialog false, nothing sent', async () => {
    const { code, line, f } = await run('key', ['w', '2'], fake({ isSessionWaiting: notWaiting }))
    expect(code).toBe(7)
    expect(f.sent).toEqual([])
    expect(line).toMatchObject({ ok: false, reason: 'no-dialog', dialog: false })
  })

  it('detector throws → dialog null', async () => {
    const { code, line } = await run('key', ['w', '2'], fake({ isSessionWaiting: async () => { throw new Error('x') } }))
    expect(code).toBe(7)
    expect(line).toMatchObject({ ok: false, reason: 'no-dialog', dialog: null })
  })

  it('--force → not checked, dialog null', async () => {
    const { code, line } = await run('key', ['w', 'Escape', '--force'], fake({ isSessionWaiting: notWaiting }))
    expect(code).toBe(0)
    expect(line).toMatchObject({ ok: true, dialog: null, keys: ['Escape'] })
  })

  it('a tmux failure mid-way → error reason, keys sent so far', async () => {
    const f = fake({
      keyDeps: () => ({
        pressKey: async (k) => { if (k === 'Enter') throw new Error('send-keys failed') },
        typeText: async () => {},
        capture: async () => DIALOG,
        sleep: async () => {},
      }),
    })
    const { code, line } = await run('key', ['w', 'Down', 'Enter'], f)
    expect(code).toBe(1)
    expect(line).toMatchObject({ ok: false, reason: 'error:send-keys failed', keys: ['Down'] })
  })
})

// ── approve / approve-key (deprecated) ──────────────────────────────────────

describe('approve / approve-key', () => {
  // 0.7.2: a numeric option is PRESSED as a key (sendKey), never pasted (+ Enter). A pasted digit
  // is ignored by the dialog (bracketed paste) and an Enter confirmed the focused option (1. Yes).
  it('approve 2 on a numbered dialog → the digit pressed as a key, no Enter (lib accounts once)', async () => {
    const { code, line, f } = await run('approve', ['w', '2'])
    expect(code).toBe(0)
    expect(f.sent).toEqual(['key:2'])
    expect(line).toMatchObject({ event: 'approve', ok: true, dialog: true, dialogRecheck: 'same', enterOmitted: true, keys: ['2'] })
    expect(line).not.toHaveProperty('len')
  })

  it('approve with a non-numbered option → option + Enter as before', async () => {
    const a = await run('approve', ['w', 'y'])
    expect(a.f.sent).toEqual(['keys:y'])
    expect(a.line).toMatchObject({ ok: true, keys: ['Enter'] })
    expect(a.line).not.toHaveProperty('enterOmitted')
  })

  it('approve N with no option line N on the dialog → exit 7 no-option, nothing sent', async () => {
    const { code, line, f } = await run('approve', ['w', '3'])
    expect(code).toBe(7)
    expect(f.sent).toEqual([])
    expect(line).toMatchObject({ ok: false, reason: 'no-option' })
    expect(f.err.join('\n')).toContain('Option 3 is not on the dialog')
  })

  it('approve --force → guard skipped, re-check still runs (key gate), digit pressed as a key, no Enter', async () => {
    const { code, line, f } = await run('approve', ['w', '1', '--force'], fake({ isSessionWaiting: notWaiting }))
    expect(code).toBe(0)
    expect(f.sent).toEqual(['key:1'])
    expect(line).toMatchObject({ dialogRecheck: 'same' })
    expect(line).toMatchObject({ ok: true, keys: ['1'], enterOmitted: true })
  })

  it('approve --force with N not on screen → sendKey(N), no Enter (force only skips the checks)', async () => {
    const { code, f } = await run('approve', ['w', '3', '--force'], fake({ isSessionWaiting: notWaiting }))
    expect(code).toBe(0)
    expect(f.sent).toEqual(['key:3'])
  })

  it('approve without a dialog → exit 7', async () => {
    const { code, line } = await run('approve', ['w'], fake({ isSessionWaiting: notWaiting }))
    expect(code).toBe(7)
    expect(line).toMatchObject({ ok: false, reason: 'no-dialog', dialog: false })
    expect(line).not.toHaveProperty('keys')
  })

  it('approve-key --named --enter → keys [Escape, Enter]', async () => {
    const { code, line } = await run('approve-key', ['w', 'Escape', '--named', '--enter'])
    expect(code).toBe(0)
    expect(line).toMatchObject({ event: 'approve-key', ok: true, keys: ['Escape', 'Enter'] })
  })

  it('approve-key bad args → bad-args', async () => {
    const { code, line } = await run('approve-key', ['w'])
    expect(code).toBe(1)
    expect(line).toMatchObject({ ok: false, reason: 'bad-args' })
  })
})

// ── dialog re-check right before the keys ───────────────────────────────────

describe('dialog re-check (approve / approve-key / key)', () => {
  const D1 = ' Bash command\n   rm -rf build\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel\n'
  const D2 = ' Bash command\n   git push --force\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel\n'
  const D1_MOVED = ' Bash command\n   rm -rf build\n Do you want to proceed?\n   1. Yes\n ❯ 2. No\n\n Esc to cancel\n'
  const CLOSED = '> 1\n────────────\n❯ \n────────────\n  ? for shortcuts\n'

  for (const cmd of [['approve', 'w', '1'], ['approve-key', 'w', 'y'], ['key', 'w', '1']] as const) {
    const [name, ...args] = cmd
    it(`${name}: dialog closed after the guard → exit 7 dialog-closed, nothing sent`, async () => {
      // calls 1-2: stable start screen; 3-4: re-check
      const { code, line, f } = await run(name, [...args], fake({}, { screens: [D1, D1, CLOSED] }))
      expect(code).toBe(7)
      expect(f.sent).toEqual([])
      expect(f.err.join('\n')).toContain('closed before the keys were sent')
      expect(line).toMatchObject({ ok: false, reason: 'dialog-closed', dialog: true, dialogRecheck: 'closed' })
      expect(line).not.toHaveProperty('keys')
      expect(line).not.toHaveProperty('len')
    })

    it(`${name}: a different dialog after the guard → exit 7 dialog-changed, nothing sent`, async () => {
      const { code, line, f } = await run(name, [...args], fake({}, { screens: [D1, D1, D2] }))
      expect(code).toBe(7)
      expect(f.sent).toEqual([])
      expect(line).toMatchObject({ ok: false, reason: 'dialog-changed', dialogRecheck: 'changed' })
    })

    it(`${name}: closes on the SECOND re-capture → still refused`, async () => {
      const { code, line, f } = await run(name, [...args], fake({}, { screens: [D1, D1, D1, CLOSED] }))
      expect(code).toBe(7)
      expect(f.sent).toEqual([])
      expect(line.reason).toBe('dialog-closed')
    })
  }

  it('same dialog with the cursor moved → same (fingerprint ignores ❯)', async () => {
    const { code, line } = await run('key', ['w', 'Enter'], fake({}, { screens: [D1, D1, D1_MOVED] }))
    expect(code).toBe(0)
    expect(line).toMatchObject({ ok: true, dialogRecheck: 'same' })
  })

  it('start screen shows no recognizable dialog (e.g. codex, server says waiting) → skipped, guard decides', async () => {
    const { code, line, f } = await run('approve-key', ['w', 'y'], fake({}, { screens: ['codex › allow? [y/n]\n'] }))
    expect(code).toBe(0)
    expect(f.sent).toEqual(['text:y'])
    expect(line).toMatchObject({ ok: true, dialogRecheck: 'skipped' })
  })

  it('re-capture throws → closed (fail closed)', async () => {
    let n = 0
    const f = fake({ capture: async () => { if (n++ < 2) return D1; throw new Error('gone') } })
    const { code, line } = await run('key', ['w', '1'], f)
    expect(code).toBe(7)
    expect(line.reason).toBe('dialog-closed')
  })

  it('--force (0.7.4) → only the guard is skipped: the start screen is still captured, re-check skipped without a dialog', async () => {
    let n = 0
    const f = fake({ isSessionWaiting: notWaiting, capture: async () => { n++; return CLOSED } })
    const { code, line } = await run('key', ['w', 'Escape', '--force'], f)
    expect(code).toBe(0)
    expect(n).toBeGreaterThan(0)
    expect(line).toMatchObject({ ok: true, dialogRecheck: 'skipped', dialog: null })
  })

  it('--force (0.7.4) with an open dialog that closes before the keys → still refused (exit 7 dialog-closed)', async () => {
    const f = fake({ isSessionWaiting: notWaiting }, { screens: [D1, D1, CLOSED] })
    const { code, line } = await run('key', ['w', '1', '--force'], f)
    expect(code).toBe(7)
    expect(f.sent).toEqual([])
    expect(line).toMatchObject({ ok: false, reason: 'dialog-closed' })
  })
})

describe('per-target input lock', () => {
  it.each([
    ['send', ['w', 'hi'], 45_000],
    ['submit', ['w', '--text-stdin'], 45_000],
    ['cancel', ['w'], 3_000],
    ['key', ['w', '1'], 3_000],
    ['approve', ['w'], 3_000],
    ['approve-key', ['w', 'y'], 3_000],
  ] as const)('%s takes the target lock and releases it', async (cmd, args, timeoutMs) => {
    const f = fake(cmd === 'send' || cmd === 'submit' ? { isSessionWaiting: notWaiting } : {}, { stdin: 'x' })
    const { line } = await run(cmd, [...args], f)
    expect(locks).toEqual([{ session: 'ist--w', timeoutMs, cmd }])
    expect(released).toEqual(['ist--w'])
    expect(line.lockWaitMs).toBe(0)
  })

  it('IST_MESSENGER_LOCK_WAIT_MS overrides the wait for every command; invalid values are ignored', () => {
    expect(lockTimeoutMs('key', { IST_MESSENGER_LOCK_WAIT_MS: '800' })).toBe(800)
    expect(lockTimeoutMs('send', { IST_MESSENGER_LOCK_WAIT_MS: ' 120000 ' })).toBe(120000)
    for (const bad of ['0', '-5', '1.5', 'abc', '', '9'.repeat(30)]) {
      expect(lockTimeoutMs('key', { IST_MESSENGER_LOCK_WAIT_MS: bad })).toBe(3_000)
      expect(lockTimeoutMs('submit', { IST_MESSENGER_LOCK_WAIT_MS: bad })).toBe(45_000)
    }
    expect(lockTimeoutMs('cancel', {})).toBe(3_000)
  })

  it('the env override reaches lock()', async () => {
    const saved = process.env.IST_MESSENGER_LOCK_WAIT_MS
    process.env.IST_MESSENGER_LOCK_WAIT_MS = '1234'
    try {
      await runCommand('key', ['w', '1'], fake().deps)
      expect(locks[0].timeoutMs).toBe(1234)
    } finally {
      if (saved === undefined) delete process.env.IST_MESSENGER_LOCK_WAIT_MS
      else process.env.IST_MESSENGER_LOCK_WAIT_MS = saved
    }
  })

  it('no lock for usage errors or unknown sessions', async () => {
    await runCommand('key', ['w'], fake().deps)
    await runCommand('key', ['gone', '1'], fake().deps)
    expect(locks).toEqual([])
  })

  it('lock busy past the wait → exit 6 lock-timeout, nothing sent, lockWaitMs', async () => {
    const f = fake({ lock: async () => { throw new LockTimeout('/locks/ist--w.lock', { pid: 4242, cmd: 'key', ts: 0 }, 5003) } })
    const { code, line } = await run('approve', ['w', '1'], f)
    expect(code).toBe(6)
    expect(f.sent).toEqual([])
    expect(f.err.join('\n')).toContain('busy')
    expect(f.err.join('\n')).toContain('pid 4242')
    expect(line).toMatchObject({ ok: false, reason: 'lock-timeout', lockWaitMs: 5003 })
  })

  it('released even when the command throws', async () => {
    const f = fake({ sendWithRetry: async () => { throw new Error('boom') }, isSessionWaiting: notWaiting })
    expect(await runCommand('send', ['w', 'hi'], f.deps)).toBe(1)
    expect(released).toEqual(['ist--w'])
  })
})

describe('leftover cleanup after pressing literal text', () => {
  const D1 = ' Bash command\n   rm -rf build\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel\n'
  const box = (t: string) => `> earlier\n${'─'.repeat(40)}\n❯ ${t}\n${'─'.repeat(40)}\n  ? for shortcuts\n`

  it('dialog gone and the box holds exactly the digit → BSpace × len, exit 7 dialog-closed, cleanup removed', async () => {
    // calls 1-2 stable start, 3-4 re-check, 5 after the press
    const { code, line, f } = await run('approve', ['w', '1'], fake({}, { screens: [D1, D1, D1, D1, box('1')] }))
    expect(code).toBe(7)
    expect(f.sent).toEqual(['key:1', 'key:BSpace']) // 0.7.2: the digit is pressed as a key
    expect(f.err.join('\n')).toContain('was deleted')
    expect(line).toMatchObject({ ok: false, reason: 'dialog-closed', cleanup: 'removed', keys: ['1', 'BSpace'] })
  })

  it('key 12 → two BSpaces', async () => {
    // + 1 capture: the check before the confirming key (runKeys)
    const { code, line, f } = await run('key', ['w', '12'], fake({}, { screens: [D1, D1, D1, D1, D1, box('12')] }))
    expect(code).toBe(7)
    expect(f.sent).toEqual(['text:12', 'key:BSpace', 'key:BSpace'])
    expect(line).toMatchObject({ cleanup: 'removed', keys: ['BSpace', 'BSpace'] })
  })

  it('digit mixed with other text → left alone, warning, exit 0, cleanup skipped-mixed', async () => {
    const { code, line, f } = await run('approve-key', ['w', '1'], fake({}, { screens: [D1, D1, D1, D1, box('hello 1')] }))
    expect(code).toBe(0)
    expect(f.sent).toEqual(['text:1'])
    expect(f.err.join('\n')).toContain('left as is')
    expect(line).toMatchObject({ ok: true, cleanup: 'skipped-mixed' })
  })

  it('dialog still (or again) open after the press → cleanup none', async () => {
    const { code, line } = await run('approve', ['w', '1'])
    expect(code).toBe(0)
    expect(line).toMatchObject({ ok: true, cleanup: 'none' })
  })

  it('not for named keys', async () => {
    const { line } = await run('key', ['w', 'Down', 'Enter'], fake({}, { screens: [D1, D1, D1, D1, box('')] }))
    expect(line).not.toHaveProperty('cleanup')
  })
  it('not for approve-key --enter', async () => {
    const { line } = await run('approve-key', ['w', '1', '--enter'], fake({}, { screens: [D1, D1, D1, D1, box('1')] }))
    expect(line).not.toHaveProperty('cleanup')
  })
  it('not with --force', async () => {
    const { line, f } = await run('key', ['w', '1', '--force'], fake({ isSessionWaiting: notWaiting }, { screens: [box('1')] }))
    expect(line).not.toHaveProperty('cleanup')
    expect(f.sent).toEqual(['text:1'])
  })
})

describe('dialogFingerprint', () => {
  const REAL = [
    '● Bash(mkdir -p /tmp/x)',
    '  ⎿  Waiting…',
    '─'.repeat(80),
    ' Bash command',
    ' Create nested test directory under scratchpad',
    '╌'.repeat(80),
    ' │ mkdir -p /tmp/x',
    '╌'.repeat(80),
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    '   2. No',
    ' Esc to cancel · Tab to amend',
  ].join('\n')

  it('real Claude Code layout (2026-10-20 sample): stable, ignores spinner above the rule and the cursor', () => {
    const fp = dialogFingerprint(REAL)
    expect(fp).toMatch(/^[0-9a-f]{12}$/)
    expect(dialogFingerprint(REAL.replace('Waiting…', 'Waiting… 3s'))).toBe(fp)
    expect(dialogFingerprint(REAL.replace(' ❯ 1. Yes\n   2. No', '   1. Yes\n ❯ 2. No'))).toBe(fp)
  })
  it('a different command or options → different', () => {
    const fp = dialogFingerprint(REAL)
    expect(dialogFingerprint(REAL.replace(' │ mkdir -p /tmp/x', ' │ rm -rf /tmp/x'))).not.toBe(fp)
    expect(dialogFingerprint(REAL.replace('2. No', '2. Yes, and don\'t ask again'))).not.toBe(fp)
  })
  it('no numbered options → null', () => {
    expect(dialogFingerprint('just text\n> \n')).toBeNull()
  })
})

// ── from / caller resolution ────────────────────────────────────────────────

describe('from resolution: --from > IST_MESSENGER_FROM > tmux', () => {
  it('--from wins over env', async () => {
    process.env.IST_MESSENGER_FROM = 'env-mgr'
    const { line } = await run('cancel', ['w', '--from', 'flag-mgr'])
    expect(line).toMatchObject({ from: 'flag-mgr', fromSrc: 'flag' })
  })
  it('env when no flag', async () => {
    process.env.IST_MESSENGER_FROM = 'env-mgr'
    const { line } = await run('cancel', ['w'])
    expect(line).toMatchObject({ from: 'env-mgr', fromSrc: 'env' })
  })
  it('ist-- prefixes are stripped from from/to; tmux names kept in fromTmux/toTmux', async () => {
    const { line } = await run('cancel', ['ist--w', '--from', 'ist--mgr'])
    expect(line).toMatchObject({ from: 'mgr', fromTmux: 'ist--mgr', fromSrc: 'flag', to: 'w', toTmux: 'ist--w' })
  })
  it('null outside tmux', async () => {
    const { line } = await run('cancel', ['w'])
    expect(line).toMatchObject({ from: null, fromSrc: null })
  })
})

describe('caller resolution: --caller > IST_MESSENGER_CALLER > parent > null', () => {
  const src = (env: Record<string, string>, parent: string | null) => ({ env, parentGuess: () => parent })

  it('resolveCaller order', () => {
    expect(resolveCaller('smon', src({ IST_MESSENGER_CALLER: 'e' }, 'p@1'))).toEqual({ caller: 'smon', callerSrc: 'flag' })
    expect(resolveCaller(undefined, src({ IST_MESSENGER_CALLER: 'e' }, 'p@1'))).toEqual({ caller: 'e', callerSrc: 'env' })
    expect(resolveCaller(undefined, src({}, 'p@1'))).toEqual({ caller: 'p@1', callerSrc: 'parent' })
    expect(resolveCaller(undefined, src({}, null))).toEqual({ caller: null, callerSrc: null })
    expect(resolveCaller(undefined, { env: {}, parentGuess: () => { throw new Error('no /proc') } })).toEqual({ caller: null, callerSrc: null })
  })

  it('--caller on the line', async () => {
    const { line } = await run('key', ['w', 'y', '--caller', 'smon'])
    expect(line).toMatchObject({ caller: 'smon', callerSrc: 'flag' })
  })

  it('parent guess on the line', async () => {
    const f = fake({ callerSources: src({}, 'smon@1.2.3') })
    const { line } = await run('cancel', ['w'], f)
    expect(line).toMatchObject({ caller: 'smon@1.2.3', callerSrc: 'parent' })
  })

  it('nothing found → caller null (not the CLI itself)', async () => {
    const { line } = await run('cancel', ['w'])
    expect(line).toMatchObject({ caller: null, callerSrc: null })
  })
})

describe('buildCtx', () => {
  it('skips value-option values when finding the target; --kind only for send', () => {
    const s = { env: {}, parentGuess: () => null }
    expect(buildCtx('send', ['--from', 'mgr', 'w', 'hi', '--kind', 'k'], s)).toMatchObject({ to: 'w', from: 'mgr', kind: 'k' })
    expect(buildCtx('key', ['--expect', 'Yes', 'w', '2'], s)).toMatchObject({ to: 'w' })
    expect(buildCtx('send', ['--', 'w', '--x'], s)).toMatchObject({ to: 'w' })
    expect(buildCtx('cancel', [], s)).toMatchObject({ to: null })
  })
})

describe('one line per command', () => {
  it('five commands → exactly five lines, one per event', async () => {
    const f = fake()
    await runCommand('key', ['w', '1'], f.deps)
    await runCommand('approve', ['w'], f.deps)
    await runCommand('approve-key', ['w', 'y'], f.deps)
    await runCommand('cancel', ['w'], f.deps)
    await runCommand('send', ['w', 'hi'], { ...f.deps, isSessionWaiting: notWaiting })
    expect(lines().map((l) => l.event)).toEqual(['key', 'approve', 'approve-key', 'cancel', 'send'])
  })

  it('IST_MESSENGER_EVENTLOG=0 → no line, command unaffected', async () => {
    process.env.IST_MESSENGER_EVENTLOG = '0'
    expect(await runCommand('cancel', ['w'], fake().deps)).toBe(0)
    expect(lines()).toEqual([])
  })
})

// ── 0.7.4: --expect-command, confirm-key pin, escalation gate ───────────────

describe('key --expect-command and the pin before the confirming key', () => {
  it('T0: the start screen\'s command does not contain the text → exit 8, nothing sent', async () => {
    const f = fake({}, { screen: PUBLISH_DIALOG })
    const { code, line } = await run('key', ['w', '1', '--expect-command', 'npm test'], f)
    expect(code).toBe(8)
    expect(f.sent).toEqual([])
    expect(line).toMatchObject({ ok: false, reason: 'expect-command-mismatch', expectCommand: 'npm test', expectCommandMatched: false })
    expect(f.err.join('\n')).toContain('glpkg publish --push false')
  })

  it('match (wrap / case-sensitive normalize) together with --expect → keys sent', async () => {
    const f = fake({}, { screen: PUBLISH_DIALOG })
    const { code, line } = await run('key', ['w', '1', '--expect', 'Yes', '--expect-command', 'glpkg publish  --push'], f)
    expect(code).toBe(0)
    expect(f.sent).toEqual(['text:1'])
    expect(line).toMatchObject({ ok: true, expectMatched: true, expectCommandMatched: true })
  })

  it('a dialog without a command frame → exit 8 (also with --force)', async () => {
    const f = fake({ isSessionWaiting: notWaiting })
    expect((await run('key', ['w', '1', '--expect-command', 'x', '--force'], f)).code).toBe(8)
    expect(f.sent).toEqual([])
  })

  it('T2: after Down, a DIFFERENT dialog (also with "Yes") is up → Enter not sent, exit 7 dialog-changed', async () => {
    // stable start ×2, re-check ×2 = publish dialog; before Enter = another command dialog
    const f = fake({}, { screens: [PUBLISH_DIALOG, PUBLISH_DIALOG, PUBLISH_DIALOG, PUBLISH_DIALOG, OTHER_DIALOG] })
    const { code, line } = await run('key', ['w', 'Down', 'Enter', '--expect', 'Yes'], f)
    expect(code).toBe(7)
    expect(f.sent).toEqual(['key:Down'])
    expect(line).toMatchObject({ ok: false, reason: 'dialog-changed', dialogConfirm: 'changed' })
  })

  it('T2: the dialog closed after Down → Enter not sent, exit 7 dialog-closed', async () => {
    const f = fake({}, { screens: [PUBLISH_DIALOG, PUBLISH_DIALOG, PUBLISH_DIALOG, PUBLISH_DIALOG, 'idle\n❯ \n'] })
    const { code, line } = await run('key', ['w', 'Down', 'Enter'], f)
    expect(code).toBe(7)
    expect(f.sent).toEqual(['key:Down'])
    expect(line).toMatchObject({ reason: 'dialog-closed' })
  })

  it('usage: --expect-command needs non-empty text', async () => {
    expect((await run('key', ['w', '1', '--expect-command', ' │ '])).code).toBe(1)
  })
})

describe('escalation gate (key / approve / approve-key)', () => {
  const SIG = targetSig('glpkg publish --push false 2>&1 | tail -8')
  const FOREMAN: Identity = { kind: 'session', session: 'ist--foreman-1', src: 'pane' }
  const COMP: Identity = { kind: 'session', session: 'ist--comp-mgr', src: 'pane' }
  const escalated = (verdict: 'deny' | 'uncertain') => ({
    status: 'fresh' as const,
    sessions: [{ session: 'w', role: 'primary', state: 'waiting', waitingStatus: 'escalated',
      escalation: { at: 1, reason: 'r', file: null, delivery: 'delivered', id: 'w-1', verdict, rule: 'tierD:deny:remote-write:glpkg publish', target: 'glpkg publish --push false 2>&1 | tail -8', sig: SIG } }],
  })
  const gated = (verdict: 'deny' | 'uncertain', identity: Identity, extra: Partial<CommandDeps['gate']> = {}, stableAllow: unknown[] = []) => {
    const consumed: unknown[] = []
    const f = fake({
      gate: {
        live: () => escalated(verdict),
        identity: async () => identity,
        config: async () => ({ approvers: ['foreman-1'], stableAllow: stableAllow as StableAllow[] }),
        consume: async (e) => { consumed.push(e); return { ok: true } },
        now: () => 1_000,
        ...extra,
      },
    }, { screen: PUBLISH_DIALOG })
    return { f, consumed }
  }

  it('non-approver on an escalated dialog → exit 10, nothing sent, gate fields logged', async () => {
    const { f } = gated('uncertain', COMP)
    const { code, line } = await run('key', ['w', '1', '--expect-command', 'glpkg publish'], f)
    expect(code).toBe(10)
    expect(f.sent).toEqual([])
    expect(line).toMatchObject({ ok: false, reason: 'gate-not-approver', gate: 'refused', escalationId: 'w-1', verdict: 'uncertain', identity: 'ist--comp-mgr', identitySrc: 'pane', screenSig: SIG, liveState: 'fresh' })
  })

  it('--force does not skip the gate', async () => {
    const { f } = gated('uncertain', COMP)
    expect((await run('key', ['w', '1', '--force'], f)).code).toBe(10)
    expect(f.sent).toEqual([])
  })

  it('approver on uncertain with --expect-command → sent', async () => {
    const a = gated('uncertain', FOREMAN)
    const r = await run('key', ['w', '1', '--expect-command', 'glpkg publish'], a.f)
    expect(r.code).toBe(0)
    expect(a.f.sent).toEqual(['text:1'])
    expect(r.line).toMatchObject({ gate: 'approver' })
  })

  it('approver without --expect-command → exit 10 gate-needs-expect-command', async () => {
    const { f } = gated('uncertain', FOREMAN)
    const { code, line } = await run('key', ['w', '1'], f)
    expect(code).toBe(10)
    expect(line).toMatchObject({ reason: 'gate-needs-expect-command' })
  })

  it('deny + stableAllow match → sent, then the entry is consumed', async () => {
    const entry = { session: 'w', sig: SIG, expiresAt: 5_000, addedBy: 'comp-mgr' }
    const { f, consumed } = gated('deny', FOREMAN, {}, [entry])
    const { code, line } = await run('key', ['w', '1', '--expect-command', 'glpkg publish'], f)
    expect(code).toBe(0)
    expect(f.sent).toEqual(['text:1'])
    expect(consumed).toEqual([entry])
    expect(line).toMatchObject({ gate: 'stable-allow', stableAllowConsumed: true })
  })

  it('deny + stableAllow, consumption fails → exit 0 + warning + log', async () => {
    const entry = { session: 'w', sig: SIG, expiresAt: 5_000 }
    const { f } = gated('deny', FOREMAN, { consume: async () => ({ ok: false, error: 'write: refused' }) }, [entry])
    const { code, line } = await run('key', ['w', '1', '--expect-command', 'glpkg publish'], f)
    expect(code).toBe(0)
    expect(line).toMatchObject({ stableAllowConsumed: false, stableAllowError: 'write: refused' })
    expect(f.err.join('\n')).toContain('could not be marked used')
  })

  it('deny + stableAllow, but the confirming key was not sent (T2 mismatch) → not consumed', async () => {
    const entry = { session: 'w', sig: SIG, expiresAt: 5_000 }
    const { f, consumed } = gated('deny', FOREMAN, {}, [entry])
    const g = fake({ gate: f.deps.gate }, { screens: [PUBLISH_DIALOG, PUBLISH_DIALOG, PUBLISH_DIALOG, OTHER_DIALOG] })
    const { code } = await run('key', ['w', 'Down', 'Enter', '--expect-command', 'glpkg publish'], g)
    expect(code).toBe(7)
    expect(consumed).toEqual([])
  })

  it('deny without stableAllow → foreman-1 refused (human only)', async () => {
    const { f } = gated('deny', FOREMAN)
    const { code, line } = await run('key', ['w', '1', '--expect-command', 'glpkg publish'], f)
    expect(code).toBe(10)
    expect(line).toMatchObject({ reason: 'gate-deny-human-only' })
  })

  it('Escape alone (reject) is never gated; identity is not even read', async () => {
    let asked = 0
    const { f } = gated('deny', COMP, { identity: async () => { asked++; return COMP } })
    expect((await run('key', ['w', 'Escape'], f)).code).toBe(0)
    expect(f.sent).toEqual(['key:Escape'])
    expect(asked).toBe(0)
  })

  it('approve / approve-key on an escalated dialog → exit 10 (even for an approver)', async () => {
    const a = gated('uncertain', FOREMAN)
    expect((await run('approve', ['w', '1'], a.f)).code).toBe(10)
    rmSync(dir, { recursive: true, force: true }); dir = mkdtempSync(join(tmpdir(), 'ist-msg-cli-cmd-')); process.env.IST_MESSENGER_EVENTLOG_DIR = dir
    const b = gated('uncertain', FOREMAN)
    const { code, line } = await run('approve-key', ['w', '1'], b.f)
    expect(code).toBe(10)
    expect(line).toMatchObject({ reason: 'gate-deprecated-command' })
    expect([...a.f.sent, ...b.f.sent]).toEqual([])
  })

  it('smon down (no fresh live file) + command dialog → non-approver exit 10 gate-no-live', async () => {
    const { f } = gated('uncertain', COMP, { live: () => ({ status: 'none', sessions: [] }) })
    const { code, line } = await run('key', ['w', '1'], f)
    expect(code).toBe(10)
    expect(line).toMatchObject({ reason: 'gate-no-live', liveState: 'none' })
  })

  it('nothing escalated → identity and approvers are not read', async () => {
    let asked = 0
    const f = fake({ gate: { ...fake().deps.gate, identity: async () => { asked++; return COMP }, config: async () => { asked++; return null } } }, { screen: PUBLISH_DIALOG })
    const { code, line } = await run('key', ['w', '1'], f)
    expect(code).toBe(0)
    expect(asked).toBe(0)
    expect(line).toMatchObject({ gate: 'not-escalated' })
  })
})

// ── 0.8.0: send-retry 0.5.0 outcomes, status 'ended', self-accounting key deps ──

describe('send-retry 0.5.0 / status 0.5.0 mapping', () => {
  const sendWith = (r: SendRetryResult) => fake({ isSessionWaiting: notWaiting, sendWithRetry: async () => r })

  it('send onto a box holding other text (send-retry 0.5.2) → submitted, exit 0, boxState logged', async () => {
    const f = sendWith({ success: true, attempts: 1, verified: true, delivered: true, outcome: 'submitted', boxState: 'other', method: 'observed' })
    const { code, line } = await run('send', ['w', 'hi'], f)
    expect(code).toBe(0)
    expect(f.err.join('\n')).not.toContain('already holds other text')
    expect(line).toMatchObject({ ok: true, outcome: 'submitted', boxState: 'other', stage: 'verified' })
  })

  it('send not-ready (no box) → exit 3, "cannot take input yet"', async () => {
    const f = sendWith({ success: true, attempts: 0, delivered: false, outcome: 'not-ready', reason: 'not-ready', method: 'observed' })
    expect((await run('send', ['w', 'hi'], f)).code).toBe(3)
    expect(f.err.join('\n')).toContain('cannot take input yet')
  })

  it('send reusedBox → not pasted again, one Enter, verified', async () => {
    const f = sendWith({ success: true, attempts: 1, delivered: true, verified: true, outcome: 'submitted', reusedBox: true, method: 'observed' })
    const { code, line } = await run('send', ['w', 'hi'], f)
    expect(code).toBe(0)
    expect(line).toMatchObject({ stage: 'verified', keys: ['Enter'], reusedBox: true })
    expect(line).not.toHaveProperty('len')
  })

  it("submit outcome 'unknown' → exit 0, not confirmed on stderr", async () => {
    const f = fake({ isSessionWaiting: notWaiting, submitIfBox: async () => ({ outcome: 'unknown', enterPressed: true, reason: 'dialog-after-enter', method: 'observed', dialog: true }) }, { stdin: 'hi' })
    const { code, line } = await run('submit', ['w', '--text-stdin'], f)
    expect(code).toBe(0)
    expect(f.err.join('\n')).toContain('delivery not confirmed')
    expect(f.out.join('\n')).toContain('not confirmed')
    expect(line).toMatchObject({ ok: true, outcome: 'unknown', keys: ['Enter'] })
  })

  it.each([
    ['send', ['w', 'hi']],
    ['key', ['w', '1']],
    ['approve', ['w', '1']],
  ] as const)("%s: status detail 'ended' → exit 1 no-session, nothing sent", async (cmd, args) => {
    const f = fake({ isSessionWaiting: async () => ({ waiting: false, detail: 'ended', source: 'tmux', reason: 'session-ended', hint: 'The tmux session no longer exists' }) })
    const { code, line } = await run(cmd, [...args], f)
    expect(code).toBe(1)
    expect(f.sent).toEqual([])
    expect(f.err.join('\n')).toContain('no longer exists')
    expect(line).toMatchObject({ ok: false, reason: 'no-session' })
  })

  it("submit: status 'ended' → exit 1 no-session", async () => {
    const f = fake({ isSessionWaiting: async () => ({ waiting: false, detail: 'ended', source: 'tmux' }) }, { stdin: 'hi' })
    const { code, line } = await run('submit', ['w', '--text-stdin'], f)
    expect(code).toBe(1)
    expect(line).toMatchObject({ reason: 'no-session' })
  })

  it('send: startup-dialog → exit 5 with the start-up message and hint', async () => {
    const f = fake({ isSessionWaiting: async () => ({ waiting: true, detail: 'question', source: 'screen', reason: 'startup-dialog', hint: 'A start-up confirmation is open' }) })
    const { code } = await run('send', ['w', 'hi'], f)
    expect(code).toBe(5)
    expect(f.err.join('\n')).toContain('start-up confirmation whose default ends the session')
  })

  it('key with self-accounting key deps (win32 / basic primitives) → keys logged once', async () => {
    const base = fake()
    const kd = base.deps.keyDeps('x')
    const deps: CommandDeps = {
      ...base.deps,
      keyDeps: (): KeyDeps => ({
        ...kd,
        pressKey: async (k) => { eventLog.current()?.addKeys(k); base.sent.push(`key:${k}`) },
        typeText: async (t) => { eventLog.current()?.addText(t); base.sent.push(`text:${t}`) },
        selfAccounting: true,
      }),
    }
    const { code, line } = await run('key', ['w', 'Escape'], { ...base, deps })
    expect(code).toBe(0)
    expect(line).toMatchObject({ keys: ['Escape'] })
  })
})

describe('start-up dialog (status reason startup-dialog)', () => {
  const startup = async () => ({ waiting: true, detail: 'question', source: 'screen', reason: 'startup-dialog', hint: 'A start-up confirmation is open' })
  const TRUST = ' Do you trust the files in this folder?\n ❯ No, exit\n   Yes, I trust this folder\n\n Enter to confirm · Esc to cancel\n'

  it.each([['approve', ['w', '1']], ['approve-key', ['w', 'y']]] as const)('%s → exit 7 startup-dialog, nothing sent', async (cmd, args) => {
    const f = fake({ isSessionWaiting: startup }, { screen: TRUST })
    const { code, line } = await run(cmd, [...args], f)
    expect(code).toBe(7)
    expect(f.sent).toEqual([])
    expect(f.err.join('\n')).toContain('start-up confirmation')
    expect(line).toMatchObject({ ok: false, reason: 'startup-dialog', guardReason: 'startup-dialog', guardSource: 'screen' })
  })

  it('key is not refused by the start-up rule (the caller picks with --expect)', async () => {
    const f = fake({ isSessionWaiting: startup }, { screen: TRUST })
    const { line } = await run('key', ['w', 'Escape'], f)
    expect(line.reason).not.toBe('startup-dialog')
  })

  it('send guard-blocked logs guardSource / guardReason', async () => {
    const f = fake({ isSessionWaiting: async () => ({ waiting: true, detail: 'permission', source: 'server' }) })
    const { line } = await run('send', ['w', 'hi'], f)
    expect(line).toMatchObject({ reason: 'guard-blocked', guardSource: 'server', guardReason: null })
  })
})

describe('target CLI from the sesh config (send-retry 0.5.1 opts.cli)', () => {
  it('send / submit pass cli and log targetCli when the config has one', async () => {
    const seen: unknown[] = []
    const f = fake({
      isSessionWaiting: notWaiting,
      sessionCli: (n) => (n === 'w' ? 'codex' : null),
      sendWithRetry: async (_s, _t, o) => { seen.push(o); return { success: true, attempts: 1, verified: true, delivered: true, outcome: 'submitted', method: 'observed' } },
      submitIfBox: async (_s, _t, o) => { seen.push(o); return { outcome: 'submitted', boxState: 'ours', enterPressed: true, stage: 'verified', method: 'observed', dialog: false } },
    }, { stdin: 'hi' })
    const a = await run('send', ['w', 'hi'], f)
    expect(a.line).toMatchObject({ targetCli: 'codex' })
    await runCommand('submit', ['w', '--text-stdin'], f.deps)
    expect(seen).toEqual([{ skipVerify: false, cli: 'codex' }, { cli: 'codex' }])
  })

  it('no config cli → nothing injected, no targetCli', async () => {
    const seen: unknown[] = []
    const f = fake({ isSessionWaiting: notWaiting, sendWithRetry: async (_s, _t, o) => { seen.push(o); return { success: true, attempts: 1, verified: true, delivered: true, outcome: 'submitted', method: 'observed' } } })
    const { line } = await run('send', ['w', 'hi'], f)
    expect(seen).toEqual([{ skipVerify: false }])
    expect(line).not.toHaveProperty('targetCli')
  })
})

describe('send --file <path|-> (long messages, M9)', () => {
  const capture = () => {
    const seen: string[] = []
    const f = fake({ isSessionWaiting: notWaiting, sendWithRetry: async (_s, t) => { seen.push(t); return { success: true, attempts: 1, verified: true, delivered: true, outcome: 'submitted', method: 'observed' } } }, { stdin: 'from stdin\n\n' })
    return { f, seen }
  }

  it('--file <path> → file text, trailing newline dropped, inner newline kept', async () => {
    const { f, seen } = capture()
    const { code } = await run('send', ['w', '--file', '/msg.txt'], f)
    expect(code).toBe(0)
    expect(seen).toEqual(['from a file\nline 2'])
  })

  it('--file - → stdin', async () => {
    const { f, seen } = capture()
    expect((await run('send', ['w', '--file', '-'], f)).code).toBe(0)
    expect(seen).toEqual(['from stdin'])
  })

  it.each([
    ['unreadable file', ['w', '--file', '/nope']],
    ['a message argument too', ['w', 'text', '--file', '/msg.txt']],
  ])('%s → exit 1 bad-args, nothing sent', async (_n, args) => {
    const { f, seen } = capture()
    const { code, line } = await run('send', args, f)
    expect(code).toBe(1)
    expect(line).toMatchObject({ reason: 'bad-args' })
    expect(seen).toEqual([])
  })

  it('empty stdin → exit 1 "is empty"', async () => {
    const e = fake({ isSessionWaiting: notWaiting }, { stdin: '\n' })
    expect((await run('send', ['w', '--file', '-'], e)).code).toBe(1)
    expect(e.err.join('\n')).toContain('is empty')
  })

  it('a large message (> 8KB) goes through unchanged', async () => {
    const big = 'x'.repeat(20_000)
    const seen: string[] = []
    const f = fake({ isSessionWaiting: notWaiting, sendWithRetry: async (_s, t) => { seen.push(t); return { success: true, attempts: 1, verified: true, delivered: true, outcome: 'submitted', method: 'observed' } } }, { stdin: big })
    const { line } = await run('send', ['w', '--file', '-'], f)
    expect(seen[0]).toHaveLength(20_000)
    expect(line).toMatchObject({ len: 20_000 })
  })
})

describe("key on a Windows '>' dialog (F-a)", () => {
  it('--expect mismatch after Down → exit 8, log alreadySent ["Down"], keys ["Down"]', async () => {
    const f = fake({}, { screen: WIN_TRUST_NO })
    const { code, line } = await run('key', ['w', 'Down', 'Enter', '--expect', 'Yes, I trust'], f)
    expect(code).toBe(8)
    expect(f.sent).toEqual(['key:Down'])
    expect(line).toMatchObject({ reason: 'expect-mismatch', alreadySent: ['Down'], keys: ['Down'] })
  })
})
