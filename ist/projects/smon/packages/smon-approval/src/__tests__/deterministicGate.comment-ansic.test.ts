import { describe, it, expect } from 'vitest'
import type { PermissionRequest } from '@ist/sbot'
import { evaluateTierD, outputRedirectTarget } from '../deterministicGate.js'
import { AutoApproveRules } from '../autoApproveRules.js'
import { segmentCommand } from '../segmentCommand.js'

/**
 * QA critical 2026-10-07 (H1/H2): a word-initial `#` (bash comment) and
 * `$'…'` / `$"…"` quoting were read differently from bash, so `^grep` / `^echo`
 * allow rules auto-approved arbitrary commands hidden behind them. Both
 * scanners (segmentCommand lexer, outputRedirectTarget) now fail closed →
 * NO_MATCH humanOnly (escalation), never MATCH.
 */

function bash(target: string): PermissionRequest {
  return { type: 'bash', action: 'run', target, fullMatch: '', isQuestion: true }
}

const rules = new AutoApproveRules([
  '^cd ',
  '^git (status|log|diff|show)',
  '^(ls|cat|grep|head|tail|echo|sort|printf|wc|find|awk|sed|tee|dd)\\b',
  '^npm run ',
])
const gate = (cmd: string) => evaluateTierD('s', bash(cmd), { autoApproveRules: rules })

describe('comment / ANSI-C / locale quoting never auto-approves', () => {
  it.each([
    "grep x #'\ntouch pwned #'",
    "grep x #'\nnode evil.js #'",
    "grep x #'\nnpm publish #'",
    "echo $'\\'' > out #'",
    "grep x $'\\'' > out #'",
    "echo $'\\'' ; touch pwned #'",
    "echo $'\\'' && python3 -c 'import os' #'",
    'echo $"a" > f',
    "grep x >#'\ntouch pwned #'",
    "grep x > #'\ntouch pwned #'",
    "grep x;#'\ntouch pwned #'",
    "grep x |#'\ntouch pwned #'",
    "grep x\t#'\ntouch pwned #'",
    "echo a$'\\x41'",
  ])('%j → not MATCH', (cmd) => {
    const v = gate(cmd)
    expect(v.outcome).not.toBe('MATCH')
    if (v.outcome === 'NO_MATCH') expect(v.humanOnly).toBe(true)
  })

  it.each([
    ["grep x #'\ntouch pwned #'", 'comment'],
    ["grep x >#y", 'comment'],
    ["echo $'\\'' > out #'", 'ansi-c-quote'],
    ['echo $"a"', 'locale-quote'],
  ])('segmentCommand(%j) → unparseable:%s', (cmd, reason) => {
    expect(segmentCommand(cmd)).toEqual({ ok: false, reason })
  })

  it('unparseable reason surfaces in the verdict', () => {
    expect(gate("grep x #'\ntouch pwned #'").reason).toMatch(/^tierD:no-match:unparseable:comment/)
    expect(gate("echo $'\\'' ; touch pwned #'").reason).toMatch(/^tierD:no-match:unparseable:ansi-c-quote/)
  })

  it('remote-write hidden behind a comment is still DENY (existing rule)', () => {
    expect(gate("grep x #'\nnpm publish #'").outcome).toBe('DENY')
  })

  it.each([
    "echo $'\\'' > out #'",
    "grep x #'\n> out #'",
    'grep a > #x',
    'grep a >#x',
    'grep a >&#x',
    'echo $"a" > f',
  ])('outputRedirectTarget(%j) fails closed', (cmd) => {
    expect(outputRedirectTarget(cmd)).toBe('(unparseable)')
  })
})

describe('legit # / $ forms keep their verdict', () => {
  it.each([
    'echo "### build ###" && npm run build',
    "grep -v '^\\s*$' f",
    'git log --format=%h#',
    'echo a#b',
    "echo '#not a comment'",
    'echo x\\#y',
    'echo x\\ #y',
    'echo ${#HOME} $#',
    'grep "$x" f',
  ])('%j → MATCH', (cmd) => {
    expect(gate(cmd).outcome).toBe('MATCH')
  })

  it.each(['echo a#b', 'git log --format=%h#', "echo '#x' 2>&1", 'echo x\\ #y'])(
    'outputRedirectTarget(%j) → null', (cmd) => {
      expect(outputRedirectTarget(cmd)).toBeNull()
    })
})
