import { describe, it, expect } from 'vitest'
import type { PermissionRequest } from '@ist/sbot'
import { rulesGuard, isProtectedConfigPath, redirectTargets } from '../rulesGuard.js'
import { evaluateTierD } from '../deterministicGate.js'
import { AutoApproveRules } from '../autoApproveRules.js'

const HOME = '/home/u'
const req = (type: PermissionRequest['type'], target: string): PermissionRequest =>
  ({ type, action: type === 'bash' ? 'execute' : type, target, fullMatch: target, isQuestion: true })
const bash = (cmd: string) => rulesGuard(req('bash', cmd), { home: HOME })

describe('isProtectedConfigPath', () => {
  it.each([
    '~/.ist/smon/allow-patterns.json',
    '$HOME/.ist/sbot/config.json',
    '${HOME}/.ist/smon/x',
    '/home/u/.ist/smon',
    '/home/u/.ist/./smon/../smon/a.json',
    '/home/u//.ist//sbot/a',
    '~/.ist/sm*/a.json',
    '~/.ist/s?on/a',
    '~/.ist/{smon,x}/a',
    '~/.ist/',
    '.ist/smon/a.json',
  ])('%s → protected', (p) => {
    expect(isProtectedConfigPath(p, { home: HOME })).toBe(true)
  })

  it.each(['~/.ist/sessions/x.json', '~/.ist/state/a', '/tmp/smon/a', '~/proj/smon/a.json', '~/.istx/smon'])(
    '%s → not protected', (p) => {
      expect(isProtectedConfigPath(p, { home: HOME })).toBe(false)
    })

  it('relative path resolved against cwd', () => {
    expect(isProtectedConfigPath('allow-patterns.json', { home: HOME, cwd: '~/.ist/smon' })).toBe(true)
    expect(isProtectedConfigPath('../smon/a', { home: HOME, cwd: '/home/u/.ist/state' })).toBe(true)
  })
})

describe('redirectTargets', () => {
  it('handles attached / detached / fd-dup forms', () => {
    expect(redirectTargets(['echo', 'x', '>', 'f'])).toEqual(['f'])
    expect(redirectTargets(['echo', 'x>>g'])).toEqual(['g'])
    expect(redirectTargets(['cmd', '2>&1', '&>h', '>|i'])).toEqual(['h', 'i'])
    expect(redirectTargets(['cmd', '>&2'])).toEqual([])
  })
})

describe('rulesGuard — smon allow', () => {
  it.each([
    'smon allow add .*',
    "smon allow add '^rm '",
    'smon allow remove ^ls',
    'smon allow rm x',
    'npx smon allow add x',
    'env A=1 smon allow add x',
    'node /p/smon-cli/dist/index.js allow add x',
    'cd /x && smon allow add .*',
    'ls; smon allow add .*',
    'smon --verbose allow add x',
  ])('%s → DENY', (cmd) => {
    expect(bash(cmd)).toMatch(/^smon allow /)
  })

  it.each(['smon allow list', 'smon allow', 'smon allow --help', 'smon rules list', 'smon status', 'echo smon allow add'])(
    '%s → allowed', (cmd) => {
      expect(bash(cmd)).toBeNull()
    })

  it('unparseable with smon allow write → DENY', () => {
    expect(bash('x=$(smon allow add .*)')).toBe('smon allow (unparseable)')
  })
})

describe('rulesGuard — config file writes (bash)', () => {
  it.each([
    'echo "{}" > ~/.ist/smon/allow-patterns.json',
    'echo x >>~/.ist/sbot/config.json',
    'jq . a.json 1> $HOME/.ist/smon/allow-patterns.json',
    'cat a &> ~/.ist/smon/a',
    'echo x | tee ~/.ist/smon/allow-patterns.json',
    'echo x | tee -a /home/u/.ist/sbot/rules.json',
    "sed -i 's/a/b/' ~/.ist/smon/allow-patterns.json",
    "sed -i.bak -e 's/a/b/' ~/.ist/smon/allow-patterns.json",
    "sed --in-place 's/a/b/' ~/.ist/sbot/x",
    "perl -pi -e 's/a/b/' ~/.ist/smon/x",
    'cp /tmp/p.json ~/.ist/smon/allow-patterns.json',
    'cp -f /tmp/p.json ~/.ist/smon/',
    'cp -t ~/.ist/smon /tmp/p.json',
    'install -m 644 p.json ~/.ist/sbot/x.json',
    'mv /tmp/p.json ~/.ist/smon/allow-patterns.json',
    'mv ~/.ist/smon/allow-patterns.json /tmp/',
    'rm -f ~/.ist/smon/allow-patterns.json',
    'truncate -s 0 ~/.ist/smon/allow-patterns.json',
    'ln -sf /tmp/p.json ~/.ist/smon/allow-patterns.json',
    'dd if=/tmp/p of=/home/u/.ist/smon/a',
    'find ~/.ist/smon -name "*.json" -delete',
    'cd ~/.ist/smon && echo x > allow-patterns.json',
    'cd ~/.ist && cp /tmp/p smon/allow-patterns.json',
    'D=~/.ist/smon; echo x > $D/allow-patterns.json',
    "node -e \"require('fs').writeFileSync(require('os').homedir()+'/.ist/smon/allow-patterns.json','{}')\"",
    "python3 -c \"open('/home/u/.ist/smon/allow-patterns.json','w').write('{}')\"",
    'vim ~/.ist/smon/allow-patterns.json',
    'sudo tee ~/.ist/smon/x',
    'git status && echo x > ~/.ist/smon/a',
  ])('%s → DENY', (cmd) => {
    expect(bash(cmd)).toMatch(/^config-write:/)
  })

  it.each([
    'cat ~/.ist/smon/allow-patterns.json',
    'jq .patterns ~/.ist/smon/allow-patterns.json',
    'grep smon ~/.ist/smon/allow-patterns.json | head',
    'ls -la ~/.ist/smon/',
    'cp ~/.ist/smon/allow-patterns.json /tmp/backup.json',
    "sed -n '1,5p' ~/.ist/smon/allow-patterns.json",
    'find ~/.ist/smon -name "*.json"',
    'echo x > /tmp/out.txt',
    'echo x > ~/.ist/sessions/x.json',
    'cmd 2>&1 | tee /tmp/log',
    'npm run build',
  ])('%s → allowed', (cmd) => {
    expect(bash(cmd)).toBeNull()
  })

  it('unparseable command mentioning protected dir → DENY', () => {
    expect(bash('cat <<EOF > ~/.ist/smon/allow-patterns.json\n{}\nEOF')).toBe('protected-path write (unparseable)')
    expect(bash('echo $(date) > /tmp/x')).toBeNull()
  })
})

describe('rulesGuard — Write/Edit tool file_path', () => {
  it.each([
    ['write', '/home/u/.ist/smon/allow-patterns.json'],
    ['edit', '~/.ist/sbot/config.json'],
    ['edit', '*** Update File: /home/u/.ist/smon/allow-patterns.json'],
  ] as const)('%s %s → DENY', (type, target) => {
    expect(rulesGuard(req(type, target), { home: HOME })).not.toBeNull()
  })

  it.each([
    ['write', '/home/u/proj/src/a.ts'],
    ['edit', '/home/u/.ist/state/sessions/x.json'],
    ['read', '/home/u/.ist/smon/allow-patterns.json'],
  ] as const)('%s %s → allowed', (type, target) => {
    expect(rulesGuard(req(type, target), { home: HOME })).toBeNull()
  })
})

describe('evaluateTierD integration', () => {
  // The live global allow list contains '^smon ' — the guard must win.
  const rules = new AutoApproveRules(['^smon ', '^echo ', '^cd ', '^node -e', '^sed '])
  const gate = (r: PermissionRequest) => evaluateTierD('w', r, { autoApproveRules: rules, home: HOME })

  it("'^smon ' rule cannot approve smon allow add", () => {
    const v = gate(req('bash', 'smon allow add .*'))
    expect(v.outcome).toBe('DENY')
    expect(v.reason).toBe('tierD:deny:rules-guard:smon allow add')
  })

  it('compound: cd && smon allow add → DENY', () => {
    expect(gate(req('bash', 'cd /x && smon allow add .*')).outcome).toBe('DENY')
  })

  it('echo > allow-patterns.json → DENY despite ^echo rule', () => {
    expect(gate(req('bash', 'echo x > ~/.ist/smon/allow-patterns.json')).outcome).toBe('DENY')
  })

  it('Write tool to ~/.ist/smon → DENY', () => {
    expect(gate(req('write', '/home/u/.ist/smon/allow-patterns.json')).outcome).toBe('DENY')
  })

  it('smon allow list still MATCHes the rule', () => {
    expect(gate(req('bash', 'smon allow list')).outcome).toBe('MATCH')
  })
})

describe('FP 1001 (c): sed/perl/ruby scripts are data, not path operands', () => {
  it('REPRO: sed -i script with { … } is not a protected path', () => {
    expect(bash('sed -i "s/probeVersion: async () => { probes++; return 1}/x/" src/__tests__/messenger.test.ts')).toBeNull()
  })

  it.each([
    "sed -i -e 's/{a,b}/c/' -e 's/[x]*/y/' src/a.ts",
    "sed -i --expression='s/{a}/b/' src/a.ts",
    "sed -ni 's/{a}/b/p' src/a.ts",
    "perl -pi -e 's/{a}*/b/' src/a.ts",
    "perl -i.bak -pe 's/{x}/y/' src/a.ts",
    "ruby -i -pe 'gsub(/{a}/, \"b\")' src/a.ts",
    "perl -ne 'print if /{a}/' src/a.ts",
  ])('%s → allowed', (cmd) => {
    expect(bash(cmd)).toBeNull()
  })

  it.each([
    "sed -i 's/a/b/' ~/.ist/smon/allow-patterns.json",
    "sed -i -e 's/{a}/b/' src/a.ts ~/.ist/sbot/config.json",
    "perl -pi -e 's/a/b/' ~/.ist/smon/x.json",
    "sed -i 's|x|~/.ist/smon/y|' src/a.ts",
    "perl -e 'unlink \"$ENV{HOME}/.ist/smon/allow-patterns.json\"'",
    "perl script.pl ~/.ist/smon/x.json",
  ])('%s → DENY', (cmd) => {
    expect(bash(cmd)).not.toBeNull()
  })
})
