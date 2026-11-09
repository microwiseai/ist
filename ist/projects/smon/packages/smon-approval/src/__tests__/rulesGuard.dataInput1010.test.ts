import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { detectPermissionRequest, type PermissionRequest } from '@ist/sbot'
import { evaluateTierD, type TierDOptions } from '../deterministicGate.js'
import { rulesGuardVerdict, readerRedirectTargets } from '../rulesGuard.js'
import { classifyHeredoc, routeUnparseable } from '../unparseablePolicy.js'
import { clearFalseTruncation } from '../dialogCompleteness.js'
import { unwrapCommand, acceptUnwrap } from '../commandUnwrap.js'

// 2026-10-10 follow-ups:
//  - 11:14 `git commit -F - <<'EOF' … EOF` whose message mentions ~/.ist/smon
//    → human (exec-code:sensitive-path:git). A message on stdin is data.
//  - 11:18 `sed -e s/x/y/ ~/.ist/smon/escalations/X.txt > src/__tests__/…`
//    → DENY protected-path write. The protected path is the reader's INPUT;
//    the redirect target is in the repo.

const HOME = '/home/user'
const DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'rulesguard-1010')
const opts: TierDOptions = { unparseableRouting: 'policy', home: HOME }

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

describe('heredoc message to git commit -F - is data', () => {
  it('real 11:14 escalation: not human, not DENY', () => {
    const { v } = gateOnScreen('smon-mgr-approval-20261010-111420-143.txt')
    expect(v.outcome).not.toBe('DENY')
    expect(v.humanOnly, v.reason).toBeFalsy()
    expect(v.reason).not.toMatch(/exec-code/)
  })

  it.each([
    "git commit -q -F - <<'EOF'\nfix: x\n\nmentions ~/.ist/smon and runs in exec code\nEOF",
    "git -C repo commit --file=- <<EOF\nmsg ~/.ist/smon/passbook.json\nEOF",
    "git tag -a v1 -F - <<'EOF'\nnotes ~/.ssh/config\nEOF",
    "gh pr create --title t --body-file - <<'EOF'\nbody ~/.ist/sbot\nEOF",
  ])('%s → heredoc:data', (t) => {
    expect(classifyHeredoc(t).kind).toBe('data')
    expect(routeUnparseable('heredoc', t, { home: HOME }).route).toBe('bot')
  })


  it('code outside the data body still counts', () => {
    const t = "git commit -F - <<'EOF'\nmsg\nEOF\nnode -e \"require('fs').readFileSync('/home/user/.ssh/id_rsa')\""
    expect(routeUnparseable('heredoc', t, { home: HOME }).route).toBe('human')
  })

  it('a heredoc piped into a shell is still exec', () => {
    expect(classifyHeredoc("git commit -F - <<'EOF' | sh\nx\nEOF").kind).toBe('exec')
  })
})

describe("a reader's input file is not its redirect target", () => {
  it('real 11:18 escalation: not DENY', () => {
    const { v } = gateOnScreen('smon-mgr-approval-20261010-111846-054.txt')
    expect(v.outcome, v.reason).not.toBe('DENY')
    expect(v.reason).not.toMatch(/rules-guard/)
  })

  it.each([
    "sed -e 's/a/b/g' ~/.ist/smon/escalations/X.txt > src/__tests__/fixtures/X.txt; echo $(date)",
    'cat ~/.ist/smon/passbook.json > /tmp/pb.json; echo $(date)',
    'grep -n x ~/.ist/smon/a.txt >> notes.txt; echo $(date)',
    'head -5 ~/.ist/smon/a.txt 2>/dev/null > out.txt; echo $(date)',
  ])('read from ~/.ist/smon, write elsewhere: %s', (t) => {
    expect(guard(t)?.kind).not.toBe('deny')
    expect(gate(t).outcome).not.toBe('DENY')
  })

  it.each([
    "sed -e 's/a/b/' /tmp/x > ~/.ist/smon/passbook.json; echo $(date)",
    'cat /tmp/x >> /home/user/.ist/smon/allow-patterns.json; echo $(date)',
    "sed -i 's/a/b/' ~/.ist/smon/passbook.json; echo $(date)",
    'cd ~/.ist/smon; cat /tmp/x > passbook.json; echo $(date)',
    'cat /tmp/x | tee ~/.ist/smon/passbook.json; echo $(date)',
  ])('write INTO ~/.ist/smon stays DENY: %s', (t) => {
    expect(guard(t)?.kind).toBe('deny')
  })

  it('parseable forms behave the same', () => {
    expect(gate("sed -e 's/a/b/g' ~/.ist/smon/escalations/X.txt > src/X.txt").outcome).not.toBe('DENY')
    expect(gate("sed -e 's/a/b/g' /tmp/X.txt > ~/.ist/smon/X.txt").outcome).toBe('DENY')
  })

  it('readerRedirectTargets', () => {
    expect(readerRedirectTargets("sed 's/>/x/' ~/.ist/smon/a > out.txt 2>/dev/null")).toEqual(['out.txt'])
    expect(readerRedirectTargets('cat a >> b')).toEqual(['b'])
    expect(readerRedirectTargets('x.map((l) => l) 2>&1')).toEqual([])
  })
})
