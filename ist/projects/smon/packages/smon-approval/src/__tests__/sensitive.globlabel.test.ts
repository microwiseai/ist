import { describe, it, expect } from 'vitest'
import { routeSensitive } from '../unparseablePolicy.js'
import { evaluateTierD } from '../deterministicGate.js'

// FP 2026-10-09 (14 escalations, e.g. escalations/smon-mgr-a-core-20261009-080825-481.txt):
// a `*/.claude/settings*.json` glob was reported as "secret dir .ssh/" (sbot's
// glob test lets `*` match `.ssh`; bash's `*` never matches dot names) and sent
// to a human. Fixed regression cases.

const bash = (t: string) => ({ type: 'bash', action: 'execute', target: t, fullMatch: t } as never)

describe('routeSensitive — literal dot components', () => {
  it.each<[string, string, 'bot' | 'human']>([
    ['secret dir .ssh/ (*/.claude/settings*.json)', 'ls */.claude/settings*.json', 'bot'],
    ['secret dir .ssh/ (/home/u/*/.claude/settings.local.json)', 'cat /home/u/*/.claude/settings.local.json', 'bot'],
    ['secret dir .ssh/ (*/.ssh/*)', 'cat */.ssh/*', 'human'], // names the secret dir
    ['secret file .npmrc (**/.npmrc)', 'ls **/.npmrc', 'human'],
    ['secret dir .ssh/ (.*)', 'ls .*', 'human'], // dot glob matches dotfiles
    ['secret dir .ssh/ (~/.ssh/id_rsa)', 'cat ~/.ssh/id_rsa', 'human'], // literal
  ])('%s → %s', (sensitive, text, want) => {
    expect(routeSensitive(sensitive, text).route).toBe(want)
  })
})

describe('gate reason no longer claims ".ssh" for a .claude glob', () => {
  // sbot >= 2.6.3 fixed the root cause: the glob is not reported at all.
  it('policy routing: never human, never labelled .ssh', () => {
    const v = evaluateTierD('w', bash('ls -la */.claude/settings*.json'), { unparseableRouting: 'policy', home: '/home/u' })
    expect(v.humanOnly).toBeFalsy()
    expect(v.reason).not.toContain('.ssh')
    expect(v.reason).not.toContain('sensitive-path')
  })

  it('legacy human routing: no false .ssh label either', () => {
    const v = evaluateTierD('w', bash('ls -la */.claude/settings*.json'), { home: '/home/u' })
    expect(v.reason).not.toContain('.ssh')
  })

  it('a real .ssh path keeps its label and stays human', () => {
    const v = evaluateTierD('w', bash('cat ~/.ssh/id_rsa'), { unparseableRouting: 'policy', home: '/home/u' })
    expect(v).toMatchObject({ outcome: 'NO_MATCH', humanOnly: true })
    expect(v.reason).toContain('.ssh')
  })
})
