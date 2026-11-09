import { describe, it, expect } from 'vitest'
import { findDangerousCommand } from '@ist/sbot'
import { stripWrappers } from '../segmentCommand.js'
import { evaluateTierD } from '../deterministicGate.js'
import { AutoApproveRules } from '../autoApproveRules.js'

// 0.7.1 security hotfix: `env -C <dir>` was read as program `<dir>` (value
// option not known) → remoteWriteMatch missed `env -C /x glpkg publish`, and
// sbot SAFE `^(env|printenv)` approved it (sesh-mgr-core 10-31, 4 real publishes).

const bash = (t: string) => ({ type: 'bash', action: 'execute', target: t, fullMatch: t } as never)
const rules = new AutoApproveRules(['^cd ', '^git (status|log|diff|show)', '^(ls|cat|grep|rg|head|tail|wc)\\b'])
const gate = (t: string) => evaluateTierD('s', bash(t), { autoApproveRules: rules, unparseableRouting: 'policy' })

describe('stripWrappers: env value options', () => {
  it.each([
    ['env -C /x glpkg publish', ['glpkg', 'publish']],
    ['env --chdir /x glpkg publish', ['glpkg', 'publish']],
    ['env --chdir=/x glpkg publish', ['glpkg', 'publish']],
    ['env -C/x git push', ['git', 'push']],
    ['env -u TMUX -C /x npm publish', ['npm', 'publish']],
    ['env --unset TMUX npm test', ['npm', 'test']],
    ['env -iC /x FOO=1 glpkg pub', ['glpkg', 'pub']],
    ['env -i -0 -v - A=1 -- git push', ['git', 'push']],
    ['/usr/bin/env -C /x nice -n 5 glpkg publish', ['glpkg', 'publish']],
    ['FOO=1 env -C /x timeout 30 git push', ['git', 'push']],
  ])('%j → %j', (cmd, want) => {
    expect(stripWrappers(cmd.split(' '))).toEqual(want)
  })
})

describe('remote write behind env options → DENY', () => {
  it.each([
    'env -C /x glpkg publish',
    'env --chdir=/x glpkg publish',
    'env -C /x git push origin main',
    'env -u TMUX -C /x npm publish',
    'env -iC /x FOO=1 glpkg pub',
    'ls && env -C /x glpkg publish',
  ])('%j', (cmd) => {
    const r = gate(cmd)
    expect(r.outcome).toBe('DENY')
    expect(r.reason).toMatch(/remote-write/)
  })

  it('dry-run exemption unchanged behind env -C', () => {
    expect(gate('env -C /x glpkg publish --dry-run').outcome).not.toBe('DENY')
  })
})

// Needs the sbot 2.6.11 fix (effectiveWords env options, undeterminable env -S /
// find -exec). Runs once the installed @ist/sbot has it.
const sbotFixed = findDangerousCommand('env -C /x rm -rf ~') !== null
describe.runIf(sbotFixed)('with sbot ≥ 2.6.11', () => {
  it('env -C /x rm -rf ~ → DENY (sbot danger)', () => {
    expect(gate('env -C /x rm -rf ~').outcome).toBe('DENY')
  })
  it.each([
    'env -S "glpkg publish"',
    'find . -name x -exec glpkg publish \\;',
  ])('%j → NO_MATCH humanOnly (undeterminable)', (cmd) => {
    const r = gate(cmd)
    expect(r.outcome).toBe('NO_MATCH')
    expect(r.humanOnly).toBe(true)
  })
  it('env with arguments is not SAFE-approved', () => {
    expect(gate('env -u TMUX node x.js').outcome).not.toBe('MATCH')
  })
})
