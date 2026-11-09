import { describe, it, expect } from 'vitest'
import type { PermissionRequest } from '@ist/sbot'
import { evaluateTierD, outputRedirectTarget } from '../deterministicGate.js'
import { AutoApproveRules } from '../autoApproveRules.js'

function bash(target: string): PermissionRequest {
  return { type: 'bash', action: 'run', target, fullMatch: '', isQuestion: true }
}

// Prefix rules shaped like the live allow-patterns.json (they also match text
// carrying a redirect, which is the hole this guard closes).
const rules = new AutoApproveRules([
  '^cd ',
  '^git (status|log|diff|show)',
  '^(ls|cat|grep|head|tail|echo|sort)\\b',
])
const gate = (cmd: string) => evaluateTierD('s', bash(cmd), { autoApproveRules: rules })

describe('evaluateTierD — output redirect never auto-approves (2026-10-06)', () => {
  it.each([
    ['grep a b > out.txt', 'out.txt'],
    ['cd /x && grep a b >> ~/.bashrc', '~/.bashrc'],
    ['ls &> f', 'f'],
    ['ls &>> f', 'f'],
    ['grep a b 2> err.log', 'err.log'],
    ['grep a b >| out.txt', 'out.txt'],
    ['grep a b >& out.txt', 'out.txt'],
    ['grep a b>out.txt', 'out.txt'],
    ['echo x 1>"/tmp/a b"', '/tmp/a b'],
    ['cat a <> f', 'f'],
    ['git log | head > /tmp/x; ls', '/tmp/x'],
    ['grep a b > /dev/null > out.txt', 'out.txt'],
  ])('%s → NO_MATCH humanOnly (output-redirect)', (cmd, target) => {
    const v = gate(cmd)
    expect(v.outcome).toBe('NO_MATCH')
    expect(v.humanOnly).toBe(true)
    expect(v.reason).toBe(`tierD:no-match:output-redirect:${target}`)
  })

  it.each([
    'grep a b 2>/dev/null',
    'grep a b > /dev/null',
    'grep a b &>/dev/null',
    'git log 2>&1 | head',
    'echo err >&2',
    'ls 2>&-',
    'grep -c x < input.txt',
    'grep ">" file.txt',
    "grep 'a > b' file.txt",
    'grep a\\>b file.txt',
    'cd /x && grep "x >> y" f | head -3',
  ])('%s → MATCH (no file write)', (cmd) => {
    expect(gate(cmd).outcome).toBe('MATCH')
  })

  it('does not loosen: a NO_MATCH command with a redirect stays NO_MATCH', () => {
    expect(gate('unknowncmd > /dev/null').outcome).toBe('NO_MATCH')
  })

  it('non-bash requests are unaffected', () => {
    const v = evaluateTierD('s', { type: 'read', action: 'read', target: 'a > b', fullMatch: '', isQuestion: true }, {
      autoApproveRules: new AutoApproveRules(['^a']),
    })
    expect(v.outcome).toBe('MATCH')
  })
})

describe('outputRedirectTarget', () => {
  it('returns null for fd dup / /dev/null / input / quoted', () => {
    for (const t of ['a 2>&1', 'a >&2', 'a >/dev/null 2>&1', 'a < f', 'a "<>"', "a '>' b"]) {
      expect(outputRedirectTarget(t)).toBeNull()
    }
  })
  it('returns the written path', () => {
    expect(outputRedirectTarget('a >> log')).toBe('log')
    expect(outputRedirectTarget('a 2>&1 > log')).toBe('log')
  })
  it('FAIL-CLOSED: unscannable text counts as a redirect (never "none")', () => {
    for (const t of [
      "grep 'abc file",          // unbalanced single quote
      'grep "abc file',          // unbalanced double quote
      'grep "a\\" file',         // escaped quote leaves it unbalanced
      "grep a > 'out",           // unbalanced quote in the target word
      'grep a >"/dev/null',      // unclosed quote must not be read as /dev/null
      'tee >(cat) < f',          // process substitution
      'grep a \\',               // trailing backslash
    ]) {
      expect(outputRedirectTarget(t), t).toBe('(unparseable)')
    }
  })
})

describe('evaluateTierD — unscannable command never MATCHes', () => {
  it.each([
    "grep 'abc file",
    'grep "abc file',
    'grep a >"/dev/null',
    'grep a > >(cat)',
    'grep a \\',
  ])('%s → NO_MATCH', (cmd) => {
    expect(gate(cmd).outcome).toBe('NO_MATCH')
  })
})
