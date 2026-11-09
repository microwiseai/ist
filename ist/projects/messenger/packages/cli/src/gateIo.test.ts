import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { consumeStableAllow, readApprovalConfig, realIdentityIo, realLiveIo, liveDir, type Runner } from './gateIo.js'
import { readLive } from './escalationGate.js'
import { targetSig } from './dialogParse.js'
import { runSig } from './sigCommand.js'

const SIG = targetSig('glpkg publish beta')
const ENTRY = { session: 'w', sig: SIG, expiresAt: 2_000, addedBy: 'comp-mgr' }

/** istate fake: keeps the value, records the argv of every call */
function istate(value: unknown, opts: { failSet?: boolean; failGet?: boolean } = {}) {
  const calls: string[][] = []
  let v = value
  const run: Runner = async (file, args) => {
    calls.push([file, ...args])
    if (args[0] === 'get') {
      if (opts.failGet) throw new Error('istate: not found')
      return JSON.stringify(v)
    }
    if (opts.failSet) throw new Error('istate: refused')
    v = JSON.parse(args[2])
    return ''
  }
  return { run, calls, value: () => v }
}

describe('readApprovalConfig', () => {
  it('reads istate global approval-approvers', async () => {
    const s = istate({ approvers: ['foreman-1'], stableAllow: [] })
    expect(await readApprovalConfig(s.run)).toEqual({ approvers: ['foreman-1'], stableAllow: [] })
    expect(s.calls[0]).toEqual(['istate', 'get', 'approval-approvers', '--scope', 'global'])
  })
  it('missing key / bad JSON / bad shape → null', async () => {
    expect(await readApprovalConfig(istate(null, { failGet: true }).run)).toBeNull()
    expect(await readApprovalConfig(async () => 'not json')).toBeNull()
    expect(await readApprovalConfig(istate({ approvers: 'x' }).run)).toBeNull()
  })
})

describe('consumeStableAllow', () => {
  it('sets usedAt on the same entry and writes the key back (global, reason, durable)', async () => {
    const s = istate({ approvers: ['foreman-1'], stableAllow: [{ ...ENTRY, package: '@ist/x@1' }, { ...ENTRY, session: 'v' }] })
    expect(await consumeStableAllow(ENTRY, 1_500, s.run)).toEqual({ ok: true })
    const set = s.calls.find((c) => c[1] === 'set')!
    expect(set.slice(0, 3)).toEqual(['istate', 'set', 'approval-approvers'])
    expect(set).toEqual(expect.arrayContaining(['--scope', 'global', '--allow-global', '--reason', '--durable']))
    expect((s.value() as { stableAllow: { usedAt?: number }[] }).stableAllow.map((e) => e.usedAt)).toEqual([1_500, undefined])
  })
  it('already used / gone / write fails → not ok (the caller warns, exit stays 0)', async () => {
    expect(await consumeStableAllow(ENTRY, 1, istate({ approvers: [], stableAllow: [{ ...ENTRY, usedAt: 5 }] }).run)).toMatchObject({ ok: false, error: expect.stringContaining('already used') })
    expect(await consumeStableAllow(ENTRY, 1, istate({ approvers: [], stableAllow: [] }).run)).toMatchObject({ ok: false })
    expect(await consumeStableAllow(ENTRY, 1, istate({ approvers: [], stableAllow: [ENTRY] }, { failSet: true }).run)).toMatchObject({ ok: false, error: expect.stringContaining('write') })
    expect(await consumeStableAllow(ENTRY, 1, istate(null, { failGet: true }).run)).toMatchObject({ ok: false, error: expect.stringContaining('read') })
  })
})

describe('realIdentityIo / realLiveIo', () => {
  it('parses tmux list-panes and $TMUX_PANE', async () => {
    const run: Runner = async (_f, args) => (args[0] === 'list-panes' ? '100\tist--foreman-1\n200\tist--w\n' : 'ist--w\n')
    const io = await realIdentityIo(run, { TMUX_PANE: '%3' })
    expect(io.panes().get(100)).toBe('ist--foreman-1')
    expect(io.envPaneSession()).toBe('ist--w')
  })
  it('tmux unreachable → no panes (identity unknown)', async () => {
    const io = await realIdentityIo(async () => { throw new Error('no server') }, {})
    expect(io.panes().size).toBe(0)
    expect(io.envPaneSession()).toBeNull()
  })
  it('live dir: $SMON_LIVE_DIR, a missing dir is "none", this process counts as alive', () => {
    expect(liveDir({ SMON_LIVE_DIR: '/x' })).toBe('/x')
    expect(readLive(realLiveIo('/nonexistent-smon-live-dir')).status).toBe('none')
    const d = mkdtempSync(join(tmpdir(), 'ist-msg-cli-live-'))
    try {
      writeFileSync(join(d, `${process.pid}.json`), JSON.stringify({ schemaVersion: 1, pid: process.pid, startedAt: 1, lastUpdated: Date.now(), sessions: [] }))
      expect(readLive(realLiveIo(d)).status).toBe('fresh')
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })
})

describe('imessenger sig', () => {
  it('prints targetSig; wrap / whitespace / │ do not change it', () => {
    const a = runSig(['glpkg publish beta'])
    expect(a).toEqual({ code: 0, out: SIG })
    expect(runSig(['glpkg', 'pub\n  lish', ' │ beta │'])).toEqual({ code: 0, out: SIG })
  })
  it('--json → {sig, normalized}; -- for text starting with --', () => {
    expect(runSig(['glpkg publish beta', '--json'])).toEqual({ code: 0, out: JSON.stringify({ sig: SIG, normalized: 'glpkgpublishbeta' }) })
    expect(runSig(['--', '--dry-run x'])).toEqual({ code: 0, out: targetSig('--dry-run x') })
  })
  it('no text / only whitespace / unknown option → usage (exit 1)', () => {
    expect(runSig([]).code).toBe(1)
    expect(runSig([' │ ']).code).toBe(1)
    expect(runSig(['x', '--nope']).code).toBe(1)
  })
})
