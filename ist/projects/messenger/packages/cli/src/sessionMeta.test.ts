import { describe, it, expect } from 'vitest'
import { sessionCli, seshName, type SessionMetaIo } from './sessionMeta.js'

const io = (files: Record<string, string>): SessionMetaIo => ({
  readFile: (p) => files[p] ?? null,
  home: () => '/h',
})
const cfg = (name: string, body: unknown) => ({ [`/h/.ist/sesh/configs/${name}.json`]: typeof body === 'string' ? body : JSON.stringify(body) })

describe('sessionCli (sesh config cli field)', () => {
  it.each([
    ['claude', 'claude'], ['codex', 'codex'], ['Codex', 'codex'],
    ['agy', 'other'], ['copilot', 'other'], ['cursor', 'other'], ['gemini', 'other'],
  ])('cli %s → %s', (v, want) => {
    expect(sessionCli('w', io(cfg('w', { name: 'w', cli: v })))).toBe(want)
  })

  it('no field / no file / malformed / non-string → null (keep send-retry detection)', () => {
    expect(sessionCli('w', io(cfg('w', { name: 'w' })))).toBeNull()
    expect(sessionCli('w', io({}))).toBeNull()
    expect(sessionCli('w', io(cfg('w', '{oops')))).toBeNull()
    expect(sessionCli('w', io(cfg('w', { cli: 3 })))).toBeNull()
    expect(sessionCli('w', io(cfg('w', { cli: ' ' })))).toBeNull()
  })

  it('tmux prefix is stripped; path-like names are refused', () => {
    expect(sessionCli('ist--m1', io(cfg('m1', { cli: 'codex' })))).toBe('codex')
    expect(seshName('../x')).toBeNull()
    expect(seshName('a/b')).toBeNull()
    expect(seshName('a..b')).toBeNull()
  })
})
