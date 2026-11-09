/**
 * `smon pass request` / `--from-request` / `--close` (passbook-design §5, P2).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { runPassWrite } from '../cli/pass.js'
import { runPassRequest, runPassRequestClose, runPassRequestList, loadRequest, requestDir, type RequestDeps } from '../cli/passRequest.js'
import type { SessionIdentity } from '../passbook/model.js'

let home: string
let sent: [string, string][]
const IDS: Record<string, SessionIdentity> = {
  w1: { name: 'w1', profile: 'tda-worker', manager: 'smon-mgr' },
  w9: { name: 'w9', profile: 'tda-worker' },
  'smon-mgr': { name: 'smon-mgr', profile: 'tda-manager' },
}
const NOW = new Date('2026-10-09T11:00:00Z')
const base = (caller: RequestDeps['caller']): RequestDeps => ({
  home, caller, now: NOW, identityOf: (n) => IDS[n] ?? { name: n }, send: (to, text) => { sent.push([to, text]) },
})
const w1 = () => base({ sessionName: 'w1', source: 'env', registered: true, profile: 'tda-worker', manager: 'smon-mgr' })
const w9 = () => base({ sessionName: 'w9', source: 'env', registered: true, profile: 'tda-worker' })
const mgr = () => base({ sessionName: 'smon-mgr', source: 'env', registered: true, profile: 'tda-manager' })
const otherMgr = () => base({ sessionName: 'other-mgr', source: 'env', registered: true, profile: 'tda-manager' })
const owner = () => base({ inTmux: false })
const passbook = () => JSON.parse(readFileSync(join(home, '.ist', 'smon', 'passbook.json'), 'utf-8'))

function request(deps = w1(), match = 'cmd:imessenger send', why = 'report back to the manager') {
  const r = runPassRequest(match, { why }, deps)
  expect(r.code).toBe(0)
  return /Request (q_[0-9a-f]{8})/.exec(r.out[0])![1]
}

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'smon-req-')); sent = [] })
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('worker request', () => {
  it('stores the request and sends [PASS-REQUEST] to the manager', () => {
    const id = request()
    const req = loadRequest(id, home)
    expect(req).toMatchObject({ id, from: 'w1', manager: 'smon-mgr', match: 'cmd:imessenger send', why: 'report back to the manager', status: 'open', at: NOW.toISOString() })
    expect(sent).toHaveLength(1)
    expect(sent[0][0]).toBe('smon-mgr')
    expect(sent[0][1]).toMatch(new RegExp(`^\\[PASS-REQUEST\\] ${id} w1: cmd:imessenger send — report back to the manager`))
    expect(existsSync(join(home, '.ist', 'smon', 'passbook.json'))).toBe(false)
  })

  it('no manager → stored, owner reviews with --list', () => {
    const r = runPassRequest('cmd:jq', {}, w9())
    expect(r.out[1]).toMatch(/No manager on record/)
    expect(sent).toEqual([])
    expect(runPassRequestList({}, owner()).out.join('\n')).toMatch(/w9 → owner {2}cmd:jq/)
  })

  it('notice failure keeps the request', () => {
    const deps = { ...w1(), send: () => { throw new Error('imessenger: no such session') } }
    const r = runPassRequest('cmd:jq', {}, deps)
    expect(r.code).toBe(0)
    expect(r.out[1]).toMatch(/not delivered \(imessenger: no such session\)/)
    expect(runPassRequestList({}, mgr()).out).toHaveLength(2)
  })

  it('notice timeout → reported as uncertain, sent once (no retry)', () => {
    let calls = 0
    const deps = { ...w1(), send: () => { calls++; throw Object.assign(new Error('spawnSync imessenger ETIMEDOUT'), { code: 'ETIMEDOUT', signal: 'SIGTERM' }) } }
    const r = runPassRequest('cmd:yq', {}, deps)
    expect(r.code).toBe(0)
    expect(calls).toBe(1)
    expect(r.out[1]).toMatch(/delivery uncertain \(not retried\)/)
  })

  it('bad match / owner terminal refused', () => {
    expect(runPassRequest('ls', {}, w1()).code).toBe(1)
    expect(runPassRequest('cmd:ls', {}, owner()).err[0]).toMatch(/from the owner terminal, use smon pass add/)
  })
})

describe('accept with --from-request', () => {
  it('manager: crew:M entry from request:<worker>; request accepted; worker notified', () => {
    const id = request()
    sent = []
    const r = runPassWrite('pass', undefined, { fromRequest: id }, mgr())
    expect(r.code).toBe(0)
    const e = passbook().entries[0]
    expect(e).toMatchObject({ scope: 'crew:smon-mgr', effect: 'pass', match: { cmd: 'imessenger send' }, by: 'smon-mgr', from: 'request:w1' })
    expect(loadRequest(id, home)).toMatchObject({ status: 'accepted', entry: e.id, closedBy: 'smon-mgr' })
    expect(sent[0]).toEqual(['w1', expect.stringMatching(new RegExp(`^\\[PASS-REQUEST\\] ${id} accepted by smon-mgr`))])
    expect(runPassWrite('pass', undefined, { fromRequest: id }, mgr()).err[0]).toMatch(/already accepted/)
  })

  it('another manager may not decide it; a worker may not either', () => {
    const id = request()
    expect(runPassWrite('pass', undefined, { fromRequest: id }, otherMgr()).err[0]).toMatch(/addressed to smon-mgr, not other-mgr/)
    expect(runPassWrite('pass', undefined, { fromRequest: id }, w1()).code).toBe(1)
    expect(loadRequest(id, home)).toMatchObject({ status: 'open' })
  })

  it('owner may decide any request, with a scope', () => {
    const id = request()
    expect(runPassWrite('pass', undefined, { fromRequest: id }, owner()).code).toBe(2)
    expect(runPassWrite('hold', undefined, { fromRequest: id, scope: 'session:w1' }, owner()).code).toBe(0)
    expect(passbook().entries[0]).toMatchObject({ scope: 'session:w1', effect: 'hold', by: 'owner', from: 'request:w1' })
  })

  it('match and --from-request together are refused; unknown id refused', () => {
    const id = request()
    expect(runPassWrite('pass', 'cmd:ls', { fromRequest: id }, mgr()).err[0]).toMatch(/either a match or --from-request/)
    expect(runPassWrite('pass', undefined, { fromRequest: 'q_00000000' }, mgr()).err[0]).toMatch(/no request q_00000000/)
    expect(runPassWrite('pass', undefined, { fromRequest: '../x' }, mgr()).err[0]).toMatch(/invalid request id/)
  })
})

describe('--close', () => {
  it('manager declines; worker notified; list --all shows it', () => {
    const id = request()
    sent = []
    const r = runPassRequestClose(id, { why: 'use cmd:imessenger send only via the script' }, mgr())
    expect(r.code).toBe(0)
    expect(loadRequest(id, home)).toMatchObject({ status: 'closed', closedBy: 'smon-mgr', closeNote: 'use cmd:imessenger send only via the script' })
    expect(sent[0][0]).toBe('w1')
    expect(runPassRequestList({}, mgr()).out).toEqual(['No open requests.'])
    expect(runPassRequestList({ all: true }, mgr()).out[1]).toMatch(/\[closed by smon-mgr\]/)
    expect(runPassRequestClose(id, {}, mgr()).code).toBe(3)
  })

  it('worker cannot close', () => {
    const id = request()
    expect(runPassRequestClose(id, {}, w1()).code).toBe(1)
    expect(existsSync(join(requestDir(home), `${id}.json`))).toBe(true)
  })
})
