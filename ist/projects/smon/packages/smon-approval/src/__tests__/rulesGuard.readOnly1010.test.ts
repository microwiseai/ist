import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { detectPermissionRequest, type PermissionRequest } from '@ist/sbot'
import { evaluateTierD, type TierDOptions } from '../deterministicGate.js'
import { rulesGuardVerdict } from '../rulesGuard.js'
import { clearFalseTruncation } from '../dialogCompleteness.js'
import { unwrapCommand, acceptUnwrap, quotedArgumentFragment } from '../commandUnwrap.js'

// 2026-10-10: read-only commands that merely NAME ~/.ist/smon were DENY
// config-write. A protected path as a read argument / search pattern goes on
// to normal routing; a WRITE to it (redirect, tee, sed -i, cp/mv destination,
// write call in exec code) stays DENY or human.

const HOME = '/home/user'
const DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'rulesguard-1010')
const opts: TierDOptions = { unparseableRouting: 'policy', home: HOME }

/** The approver's pre-gate pipeline on a recorded screen. */
function gateOnScreen(file: string) {
  const lines = readFileSync(join(DIR, file), 'utf-8').split('\n')
  const screen = lines.slice(lines.findIndex((l) => /^─+ screen: /.test(l)) + 1).join('\n')
  let req = detectPermissionRequest(screen) as PermissionRequest
  expect(req?.type).toBe('bash')
  req = clearFalseTruncation(req, screen).request
  if (req.target!.includes('\n')) {
    const u = unwrapCommand(req.target!, screen)
    const base = req
    if (acceptUnwrap(u, (t) => evaluateTierD('s', { ...base, target: t, fullMatch: t }, opts).outcome)) {
      req = { ...req, target: u.text, fullMatch: u.text }
    }
  }
  return { req, v: evaluateTierD('s', req, opts) }
}

const bash = (target: string): PermissionRequest => ({ type: 'bash', action: 'execute', target, fullMatch: target, isQuestion: true })
const gate = (t: string) => evaluateTierD('s', bash(t), opts)
const guard = (t: string) => rulesGuardVerdict(bash(t), { home: HOME })

describe('real 2026-10-10 false positives — no longer DENY', () => {
  it('smon-mgr-approval 10:57 — `F=~/.ist/smon/… npx tsx -e "readFileSync … (l) => /re/"`', () => {
    const { v } = gateOnScreen('smon-mgr-approval-20261010-105703-981.txt')
    expect(v.outcome).not.toBe('DENY')
    expect(v.reason).not.toMatch(/rules-guard:config-write/)
  })

  it('smon-mgr-core 10:36 — two greps whose pattern names .ist/smon, wrapped after `grep -rn`', () => {
    const { req, v } = gateOnScreen('smon-mgr-core-20261010-103621-980.txt')
    expect(req.target).not.toContain('\n') // the screen wrap was joined
    expect(req.target).toContain('grep -rn "\\.ist/smon')
    expect(v.outcome).not.toBe('DENY')
    expect(v.reason).not.toMatch(/rules-guard/)
  })
})

describe('read / search mentions → not DENY', () => {
  it.each([
    'grep -rn "\\.ist/smon\\|status\\.json\\|renameSync" src --include=*.ts',
    'grep -rn ".ist/smon|status.json" src',
    'cat ~/.ist/smon/escalations/a.txt',
    'head -20 ~/.ist/smon/passbook.json',
    'rg -n "writeFileSync" ~/.ist/smon/logs',
    'ls ~/.ist/smon/escalations | grep 20261010 | head',
    `F=~/.ist/smon/escalations/a.txt node -e "const fs=require('fs'); fs.readFileSync(process.env.F,'utf-8').split('\\n').filter((l) => l.length > 0).map((l) => /x/.test(l))"`,
    `python3 -c "print(open('/home/user/.ist/smon/status.json').read())"`,
  ])('%s', (t) => {
    const v = gate(t)
    expect(v.outcome, v.reason).not.toBe('DENY')
  })

  it('unparseable text: a reader with a quoted pattern naming the path is not a write', () => {
    // $(…) makes it unparseable → coarse statement guard
    const t = 'grep -rn "renameSync\\|\\.ist/smon" src | head -$(echo 20)'
    expect(guard(t)?.kind).not.toBe('deny')
    expect(gate(t).outcome).not.toBe('DENY')
  })
})

describe('writes to the protected path → still DENY (or human)', () => {
  it.each([
    'echo x > ~/.ist/smon/passbook.json',
    'echo x >> /home/user/.ist/smon/allow-patterns.json',
    'cat a | tee ~/.ist/smon/passbook.json',
    "sed -i 's/a/b/' ~/.ist/smon/passbook.json",
    'cp /tmp/p.json ~/.ist/smon/passbook.json',
    'mv /tmp/p.json /home/user/.ist/smon/passbook.json',
    `node -e "require('fs').writeFileSync('/home/user/.ist/smon/passbook.json', '{}')"`,
    `F=~/.ist/smon/passbook.json node -e "const fs=require('fs'); fs.writeFileSync(process.env.F, '[]'); [1].map((x) => x)"`,
    `python3 -c "open('/home/user/.ist/smon/passbook.json','w').write('{}')"`,
  ])('%s', (t) => {
    expect(gate(t).outcome).toBe('DENY')
  })

  it('unparseable: a reader redirecting into the protected path is DENY', () => {
    const t = 'grep -rn "x" src > ~/.ist/smon/out-$(date +%s).txt'
    expect(guard(t)?.kind).toBe('deny')
  })

  it('an arrow-function filter does not hide a real redirect-style write hint', () => {
    expect(guard(`node -e "x.map((l) => l); fs.appendFileSync('/home/user/.ist/smon/a', 'x')"`)?.kind).toBe('deny')
  })
})

describe('quotedArgumentFragment', () => {
  it('a quoted pattern no program could be named after', () => {
    expect(quotedArgumentFragment('"\\.ist/smon\\|\\.pid" ../src --include=*.ts')).toBe(true)
    expect(quotedArgumentFragment("'a b' x")).toBe(true)
  })
  it('a plain word / plausible program name is not', () => {
    expect(quotedArgumentFragment('rm -rf ~/.ist/smon')).toBe(false)
    expect(quotedArgumentFragment('"rm" -rf x')).toBe(false)
    expect(quotedArgumentFragment('"/usr/bin/rm" -rf x')).toBe(false)
  })
})
