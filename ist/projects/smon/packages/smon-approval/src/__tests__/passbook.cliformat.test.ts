import { describe, it, expect } from 'vitest'
import { parsePassbook, normalizeEntry, viewFor } from '../passbook.js'
import { evaluateTierD } from '../deterministicGate.js'

// Fixed on-disk format written by smon-cli (passbook/store.ts serializeEntry):
// scope as TEXT, match as a plain object, from: null. smon-approval must read it.
const CLI_FILE = {
  schemaVersion: 1,
  entries: [
    { id: 'p_0a1b2c3d', scope: 'crew:smon-mgr', effect: 'pass', match: { cmd: 'imessenger send' }, by: 'smon-mgr', at: '2026-10-09T10:00:00.000Z', from: null },
    { id: 'p_1a1b2c3d', scope: 'fleet', effect: 'block', match: { cmd: 'tmux send-keys' }, note: 'key injection', by: 'owner', at: '2026-10-09T10:01:00.000Z', from: null },
    { id: 'p_2a1b2c3d', scope: 'profile:tda-worker', effect: 'hold', match: { re: '^git push\\b' }, by: 'owner', at: '2026-10-09T10:02:00.000Z', from: 'migrated:allow-patterns' },
    { id: 'p_3a1b2c3d', scope: 'session:smon-mgr-a-*', effect: 'pass', match: { script: '/home/u/bin/esc.sh', sha256: 'a'.repeat(64) }, reach: 'segment', by: 'owner', at: '2026-10-09T10:03:00.000Z', from: null },
    { id: 'p_4a1b2c3d', scope: 'crew:', effect: 'pass', match: { cmd: 'ls' }, by: 'owner', at: '2026-10-09T10:04:00.000Z', from: null }, // invalid scope
  ],
}

describe('smon-cli on-disk passbook format', () => {
  it('text scopes are parsed; invalid ones are reported, not fatal', () => {
    const r = parsePassbook(CLI_FILE)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.entries.map((e) => [e.id, e.scope])).toEqual([
      ['p_0a1b2c3d', { kind: 'crew', manager: 'smon-mgr' }],
      ['p_1a1b2c3d', { kind: 'fleet' }],
      ['p_2a1b2c3d', { kind: 'profile', name: 'tda-worker' }],
      ['p_3a1b2c3d', { kind: 'session', glob: 'smon-mgr-a-*' }],
    ])
    expect(r.invalid).toEqual([expect.objectContaining({ index: 4, id: 'p_4a1b2c3d' })])
  })

  it('object scopes (older in-process form) still work', () => {
    expect(normalizeEntry({ id: 'p_x', scope: { kind: 'fleet' }, effect: 'pass', match: { cmd: 'ls' }, by: 'o', at: 't' }).ok).toBe(true)
  })

  it('missing entries → empty passbook; unknown schemaVersion → error', () => {
    expect(parsePassbook({ schemaVersion: 1 })).toEqual({ ok: true, entries: [], invalid: [] })
    expect(parsePassbook({ schemaVersion: 2, entries: [] }).ok).toBe(false)
  })

  it('the parsed cli file drives the gate (scope × effect)', () => {
    const r = parsePassbook(CLI_FILE)
    if (!r.ok) throw new Error(r.error)
    const worker = { name: 'smon-mgr-a-cli', profile: 'tda-worker', manager: 'smon-mgr' }
    const bash = (t: string) => ({ type: 'bash', action: 'execute', target: t, fullMatch: t } as never)
    // imessenger is a built-in fleet pass (owner 2026-10-09); the entry is not needed
    expect(evaluateTierD(worker.name, bash("imessenger send smon-mgr 'done'"), { passbook: r.entries, identity: worker }))
      .toMatchObject({ outcome: 'MATCH', reason: 'tierD:builtin:messaging[imessenger]' })
    expect(evaluateTierD(worker.name, bash('tmux send-keys -t x Enter'), { passbook: r.entries, identity: worker }))
      .toMatchObject({ outcome: 'DENY', entry: 'p_1a1b2c3d' })
    expect(viewFor(r.entries, worker).judge({ text: 'git push origin main' })?.entry.id).toBe('p_2a1b2c3d')
  })
})
