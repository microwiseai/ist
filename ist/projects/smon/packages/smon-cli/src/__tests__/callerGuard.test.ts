import { describe, it, expect, afterAll } from 'vitest'
import { mkdirSync, writeFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  classifyCaller,
  gatherCallerInfo,
  resolveSession,
  readAncestorPids,
  type ResolveDeps,
} from '../cli/callerGuard.js'

function deps(p: Partial<ResolveDeps> = {}): ResolveDeps {
  return {
    env: {},
    tmuxCurrentSession: () => undefined,
    tmuxPanePids: () => new Map(),
    ancestorPids: () => [100, 50, 1],
    ...p,
  }
}

describe('classifyCaller (pure)', () => {
  it.each(['tda-worker', 'tda-worker-bypass', 'TDA-WORKER', 'qa-code'])('worker profile %s → deny', (profile) => {
    const v = classifyCaller({ sessionName: 's', source: 'tmux', inTmux: true, registered: true, profile })
    expect(v.allow).toBe(false)
    expect(v.signals).toContain(`profile=${profile}`)
  })

  it('manager profile → allow (even with manager key, i.e. sub-manager)', () => {
    expect(classifyCaller({ sessionName: 'm', source: 'tmux', inTmux: true, registered: true, profile: 'tda-manager' }).allow).toBe(true)
    expect(classifyCaller({ sessionName: 'm', registered: true, profile: 'tda-manager', manager: 'top' }).allow).toBe(true)
  })

  it('manager key + unknown profile → deny', () => {
    const v = classifyCaller({ sessionName: 'x', registered: true, profile: 'custom', manager: 'smon-mgr' })
    expect(v.allow).toBe(false)
    expect(v.signals).toContain('state.manager=smon-mgr')
  })

  it('ist session with no metadata → deny (fail-closed)', () => {
    const v = classifyCaller({ sessionName: 'ghost', source: 'tmux', inTmux: true, tmuxSession: 'ist--ghost', registered: false })
    expect(v.allow).toBe(false)
    expect(v.reason).toContain('fail-closed')
  })

  it('IST_SESSION set, no metadata → deny', () => {
    expect(classifyCaller({ sessionName: 'e', source: 'env', inTmux: false, registered: false }).allow).toBe(false)
  })

  it('non-worker non-manager profile inside ist → deny', () => {
    expect(classifyCaller({ sessionName: 'c', source: 'tmux', registered: true, profile: 'comfozi-doc-parser-codex' }).allow).toBe(false)
    expect(classifyCaller({ sessionName: 'c', registered: true, profile: 'tda-workerx' }).allow).toBe(false)
  })

  it('TMUX set but session undeterminable → deny', () => {
    const v = classifyCaller({ inTmux: true })
    expect(v.allow).toBe(false)
    expect(v.signals).toContain('TMUX=set')
  })

  it('owner terminal: no TMUX → allow', () => {
    expect(classifyCaller({ inTmux: false }).allow).toBe(true)
  })

  it('owner terminal: non-ist tmux session → allow', () => {
    expect(classifyCaller({ inTmux: true, tmuxSession: 'main' }).allow).toBe(true)
  })
})

describe('resolveSession', () => {
  it('prefers IST_SESSION', () => {
    expect(resolveSession(deps({ env: { IST_SESSION: 'abc', TMUX: '/x' } }))).toMatchObject({ sessionName: 'abc', source: 'env' })
  })

  it('tmux ist-- session', () => {
    expect(resolveSession(deps({ env: { TMUX: '/x' }, tmuxCurrentSession: () => 'ist--w1' }))).toEqual({
      sessionName: 'w1', source: 'tmux', inTmux: true, tmuxSession: 'ist--w1',
    })
  })

  it('tmux non-ist session → no session name', () => {
    expect(resolveSession(deps({ env: { TMUX: '/x' }, tmuxCurrentSession: () => 'main' }))).toEqual({ inTmux: true, tmuxSession: 'main' })
  })

  it('TMUX scrubbed: finds session via ancestor pane pid', () => {
    const r = resolveSession(deps({ tmuxPanePids: () => new Map([[50, 'ist--w2'], [999, 'ist--other']]) }))
    expect(r).toEqual({ sessionName: 'w2', source: 'ancestry', inTmux: false, tmuxSession: 'ist--w2' })
  })

  it('tmux query fails but ancestry works', () => {
    const r = resolveSession(deps({ env: { TMUX: '/x' }, tmuxPanePids: () => new Map([[100, 'ist--w3']]) }))
    expect(r.sessionName).toBe('w3')
  })

  it('nothing found → just inTmux flag', () => {
    expect(resolveSession(deps())).toEqual({ inTmux: false })
  })

  it('readAncestorPids includes self and walks up', () => {
    const pids = readAncestorPids()
    expect(pids[0]).toBe(process.pid)
    expect(pids).toContain(process.ppid)
  })
})

describe('gatherCallerInfo (real schema shape)', () => {
  const home = join(tmpdir(), `smon-callerguard-${process.pid}`)
  mkdirSync(join(home, '.ist', 'sessions'), { recursive: true })
  mkdirSync(join(home, '.ist', 'state', 'sessions'), { recursive: true })
  writeFileSync(
    join(home, '.ist', 'sessions', 'w1.json'),
    JSON.stringify({ tmux_session: 'ist--w1', profile: 'tda-worker-bypass', cliType: 'claude' }),
  )
  writeFileSync(join(home, '.ist', 'state', 'sessions', 'w1.json'), JSON.stringify({ manager: 'smon-mgr' }))
  writeFileSync(join(home, '.ist', 'sessions', 'm1.json'), JSON.stringify({ profile: 'tda-manager' }))
  writeFileSync(join(home, '.ist', 'sessions', 'bad.json'), '{not json')
  afterAll(() => rmSync(home, { recursive: true, force: true }))
  const inSession = (name: string) => deps({ env: { TMUX: '/x' }, tmuxCurrentSession: () => `ist--${name}` })

  it('worker session → deny', () => {
    const info = gatherCallerInfo(inSession('w1'), home)
    expect(info).toMatchObject({ sessionName: 'w1', registered: true, profile: 'tda-worker-bypass', manager: 'smon-mgr' })
    expect(classifyCaller(info).allow).toBe(false)
  })

  it('manager session → allow', () => {
    expect(classifyCaller(gatherCallerInfo(inSession('m1'), home)).allow).toBe(true)
  })

  it('corrupt / missing metadata inside ist → deny', () => {
    expect(classifyCaller(gatherCallerInfo(inSession('bad'), home)).allow).toBe(false)
    expect(classifyCaller(gatherCallerInfo(inSession('nope'), home)).allow).toBe(false)
  })

  it('path-traversal name is not read, still denied', () => {
    const info = gatherCallerInfo(deps({ env: { IST_SESSION: '../../etc/passwd' } }), home)
    expect(info.profile).toBeUndefined()
    expect(classifyCaller(info).allow).toBe(false)
  })

  it('owner terminal → allow', () => {
    expect(classifyCaller(gatherCallerInfo(deps(), home)).allow).toBe(true)
  })
})
