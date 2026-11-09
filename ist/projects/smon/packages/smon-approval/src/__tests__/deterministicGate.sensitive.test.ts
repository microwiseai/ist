import { describe, it, expect } from 'vitest'
import type { PermissionRequest } from '@ist/sbot'
import { evaluateTierD } from '../deterministicGate.js'
import { AutoApproveRules } from '../autoApproveRules.js'

// D9/D10 gate side (plan-scoped-rules §5.1, FP cleanup 1001):
//   - a sensitive-path operand → NO_MATCH humanOnly, even when an allow rule or
//     SAFE would match (rules/SAFE/bot must never open credentials);
//   - dangerous commands still DENY (DENY outranks sensitive);
//   - data that merely *mentions* secrets or dangerous commands is not DENY.

const HOME = '/home/u'
const req = (type: PermissionRequest['type'], target: string): PermissionRequest =>
  ({ type, action: 'run', target, fullMatch: '', isQuestion: true })
const rules = new AutoApproveRules(['^cd ', '^(ls|cat|grep|head|tail|echo)\\b', '^git ', '^python'])
const gate = (cmd: string, type: PermissionRequest['type'] = 'bash') =>
  evaluateTierD('s', req(type, cmd), { autoApproveRules: rules, home: HOME })

describe('evaluateTierD — sensitive path → NO_MATCH humanOnly', () => {
  for (const cmd of [
    'cat ~/.npmrc',
    'cat /home/u/.ssh/id_ed25519',
    'head -5 .env',
    'cd /x && cat ~/.aws/credentials',
    'grep -r foo ~/.config/gh/',
  ]) {
    it(`${cmd} → NO_MATCH humanOnly (rule/SAFE would have matched)`, () => {
      const v = gate(cmd)
      expect(v.outcome).toBe('NO_MATCH')
      expect(v.humanOnly).toBe(true)
      expect(v.reason).toMatch(/^tierD:no-match:sensitive-path:/)
    })
  }

  it('read/write/edit of a credential file → humanOnly', () => {
    for (const t of ['read', 'write', 'edit'] as const) {
      const v = gate('/home/u/.npmrc', t)
      expect(v.outcome).toBe('NO_MATCH')
      expect(v.humanOnly).toBe(true)
    }
  })

  it('dangerous + sensitive → DENY wins', () => {
    expect(gate('rm -rf ~/.ssh').outcome).toBe('DENY')
  })

  it('unparseable + sensitive → humanOnly (not a bot hand-off)', () => {
    const v = gate('cat ~/.npmrc | tee $(date).log')
    expect(v.outcome).toBe('NO_MATCH')
    expect(v.humanOnly).toBe(true)
  })

  for (const cmd of [
    'grep -r token src/',
    'cat src/tokenPreflight.ts',
    'cat .env.example',
    'git commit -m "remove password field"',
  ]) {
    it(`no FP: ${cmd} → not humanOnly, not DENY`, () => {
      const v = gate(cmd)
      expect(v.outcome).not.toBe('DENY')
      expect(v.humanOnly).toBeFalsy()
    })
  }
})

describe('QA 1002 LOW (gate side): undeterminable → NO_MATCH humanOnly, never a rule match', () => {
  // `ssh host CMD…` is plain words for segmentCommand (parseable) while sbot
  // recurses one level per ssh → a long chain is too deep for sbot to judge.
  const sshRules = new AutoApproveRules(['^ssh '])
  const g = (cmd: string) => evaluateTierD('s', req('bash', cmd), { autoApproveRules: sshRules, home: HOME })
  const chain = (n: number, inner: string) => `${'ssh h '.repeat(n)}${inner}`

  it('ssh ×8 chain → humanOnly even though ^ssh matches', () => {
    const v = g(chain(8, 'ls'))
    expect(v).toMatchObject({ outcome: 'NO_MATCH', humanOnly: true })
    expect(v.reason).toMatch(/^tierD:no-match:undeterminable: /)
  })

  it('short chain is judged normally (rule MATCH)', () => {
    expect(g(chain(2, 'ls')).outcome).toBe('MATCH')
  })

  it('deep chain + real danger in another segment → DENY wins', () => {
    expect(g(`${chain(8, 'ls')}; rm -rf ~`).outcome).toBe('DENY')
  })
})

describe('evaluateTierD — dangerous-looking DATA is not DENY (gate regression)', () => {
  it('heredoc writing docs that mention rm -rf / → NO_MATCH humanOnly + label, not DENY (FP 1001 d)', () => {
    const v = gate("cat > notes.md <<'EOF'\nnever run rm -rf / here\nEOF")
    expect(v.outcome).toBe('NO_MATCH')
    expect(v.humanOnly).toBe(true)
    expect(v.reason).toMatch(/^tierD:no-match:unparseable:heredoc; dangerous-looking text: \/.+\/$/)
  })

  it('FP 1001 d: unparseable without danger text → humanOnly, plain reason', () => {
    const v = gate('python3 - <<EOF\nprint(1)\nEOF')
    expect(v).toMatchObject({ outcome: 'NO_MATCH', humanOnly: true, reason: 'tierD:no-match:unparseable:heredoc' })
  })

  it('FP 1001 d: unparseable remote write still DENY', () => {
    expect(gate('x=$(git push origin main)').outcome).toBe('DENY')
  })

  it('FP 1001 d: unparseable rules-guard hit still DENY', () => {
    expect(gate("cat > ~/.ist/smon/allow-patterns.json <<'EOF'\n[]\nEOF").outcome).toBe('DENY')
  })

  it('FP 1001 d: unparseable dry-run publish → humanOnly, not DENY', () => {
    const v = gate('out=$(glpkg publish --dry-run)')
    expect(v).toMatchObject({ outcome: 'NO_MATCH', humanOnly: true })
  })

  it('grep for a dangerous string → MATCH via rule', () => {
    expect(gate("grep -rn 'git push --force' docs/").outcome).toBe('MATCH')
  })

  it('heredoc piped to a shell is still judged → DENY', () => {
    expect(gate("bash <<'EOF'\nrm -rf /\nEOF").outcome).toBe('DENY')
  })
})
