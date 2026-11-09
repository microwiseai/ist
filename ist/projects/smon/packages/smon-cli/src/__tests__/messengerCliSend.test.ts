/**
 * smon-cli → imessenger CLI: sender in env only (no --from arg), timeout, exit-3 detection.
 * Injected exec — no real imessenger / tmux.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { imessengerSend, isTimedOut, isUndelivered, sendFailureKind, messengerEnv, sendArgs, smonFrom, watchFrom, MESSENGER_TIMEOUT_MS, type ExecFile } from '../messenger/cliSend.js'
import { sendNotice, GATEKEEPER_FROM } from '../gatekeeper/notify.js'
import { defaultSend, PASS_REQUEST_FROM } from '../cli/passRequest.js'

type Call = { file: string; args: string[]; opts: Parameters<ExecFile>[2] }
function recorder() {
  const calls: Call[] = []
  const exec: ExecFile = (file, args, opts) => { calls.push({ file, args, opts }); return '' }
  return { calls, exec }
}

const saved = { TMUX: process.env.TMUX, FROM: process.env.IST_MESSENGER_FROM, CALLER: process.env.IST_MESSENGER_CALLER }
afterEach(() => {
  for (const [k, v] of [['TMUX', saved.TMUX], ['IST_MESSENGER_FROM', saved.FROM], ['IST_MESSENGER_CALLER', saved.CALLER]] as const) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

describe('messenger cliSend', () => {
  it('ids: smon:<watch>, self-watch → smon:<manager>', () => {
    expect(smonFrom('w1')).toBe('smon:w1')
    expect(watchFrom({ watchName: 'w1' })).toBe('smon:w1')
    expect(watchFrom({ watchName: 'w1', selfWatchManager: 'stats-mgr' })).toBe('smon:stats-mgr')
    expect(watchFrom({ watchName: 'w1', selfWatchManager: null })).toBe('smon:w1')
  })

  it('argv: no --from (nor any new flag) — the sender goes in env only', () => {
    expect(sendArgs('m', 'hi')).toEqual(['send', 'm', 'hi'])
  })

  it('env: caller smon-cli + from, explicit values win over inherited env (daemon TMUX of a manager)', () => {
    process.env.TMUX = '/tmp/tmux-1000/default,1,0'
    process.env.IST_MESSENGER_FROM = 'stats-mgr'
    process.env.IST_MESSENGER_CALLER = 'someone'
    const r = recorder()
    imessengerSend('w1', 'hello', 'smon:gatekeeper', r.exec)
    expect(r.calls).toHaveLength(1)
    const c = r.calls[0]
    expect(c.file).toBe('imessenger')
    expect(c.args).toEqual(['send', 'w1', 'hello'])
    expect(c.args).not.toContain('--from')
    expect(c.opts.env.IST_MESSENGER_FROM).toBe('smon:gatekeeper')
    expect(c.opts.env.IST_MESSENGER_CALLER).toBe('smon-cli')
    expect(c.opts.timeout).toBe(60_000)
    expect(MESSENGER_TIMEOUT_MS).toBe(60_000)
    expect(messengerEnv('smon:a', { TMUX: 't', PATH: '/bin' })).toEqual({ TMUX: 't', PATH: '/bin', IST_MESSENGER_CALLER: 'smon-cli', IST_MESSENGER_FROM: 'smon:a' })
  })

  it('timeout (ETIMEDOUT / SIGTERM) → uncertain; exit 3 → undelivered; else fail', () => {
    const t1 = Object.assign(new Error('spawnSync imessenger ETIMEDOUT'), { code: 'ETIMEDOUT' })
    const t2 = Object.assign(new Error('killed'), { signal: 'SIGTERM', status: null })
    expect(isTimedOut(t1)).toBe(true)
    expect(isTimedOut(t2)).toBe(true)
    expect(isTimedOut(Object.assign(new Error('x'), { status: 1 }))).toBe(false)
    expect(sendFailureKind(t1)).toBe('uncertain')
    expect(sendFailureKind(Object.assign(new Error('x'), { status: 3 }))).toBe('undelivered')
    expect(sendFailureKind(new Error('ENOENT'))).toBe('fail')
  })

  it('isUndelivered: exit status 3 only', () => {
    expect(isUndelivered(Object.assign(new Error('x'), { status: 3 }))).toBe(true)
    expect(isUndelivered(Object.assign(new Error('x'), { status: 1 }))).toBe(false)
    expect(isUndelivered(new Error('timeout'))).toBe(false)
    expect(isUndelivered(null)).toBe(false)
  })

  it('gatekeeper notice and pass-request notice use the shared sender', () => {
    const r = recorder()
    expect(sendNotice('smon-mgr', '[smon] CLI-ALLOW-ADDED f +1: a', r.exec)).toBe(true)
    defaultSend('mgr', '[PASS-REQUEST] q_1 w: x', r.exec)
    expect(GATEKEEPER_FROM).toBe('smon:gatekeeper')
    expect(PASS_REQUEST_FROM).toBe('smon:pass-request')
    expect(r.calls.map((c) => [c.args, c.opts.env.IST_MESSENGER_FROM, c.opts.env.IST_MESSENGER_CALLER, c.opts.timeout])).toEqual([
      [['send', 'smon-mgr', '[smon] CLI-ALLOW-ADDED f +1: a'], 'smon:gatekeeper', 'smon-cli', 60_000],
      [['send', 'mgr', '[PASS-REQUEST] q_1 w: x'], 'smon:pass-request', 'smon-cli', 60_000],
    ])
    for (const c of r.calls) expect(c.args).not.toContain('--from')
  })

  it('exec failure propagates (status kept for the exit-3 check)', () => {
    const exec: ExecFile = () => { throw Object.assign(new Error('undelivered'), { status: 3 }) }
    let err: unknown
    try { sendNotice('m', 't', exec) } catch (e) { err = e }
    expect(isUndelivered(err)).toBe(true)
  })
})
