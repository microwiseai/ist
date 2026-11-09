import { describe, it, expect } from 'vitest'
import type { PermissionRequest } from '@ist/sbot'
import { rulesGuard, messageWords } from '../rulesGuard.js'

// FP 2026-10-09 escalations/smon-mgr-a-sbot-20261009-084743-060.txt:
// `git add … && git commit -m "…confirm/judge model tiers via ~/.ist/sbot/config.json judge.*"`
// in the repo checkout …/packages/sbot was DENY'd as a config write. Only the
// real ~/.ist/sbot|smon is protected; message text is data.

const HOME = '/home/u'
const req = (target: string): PermissionRequest =>
  ({ type: 'bash', action: 'execute', target, fullMatch: target, isQuestion: true })
const guard = (cmd: string) => rulesGuard(req(cmd), { home: HOME })

const REPO = '/home/u/manager24/workspace-center/integrated-session-tools/projects/smon/packages/sbot'

describe('rules-guard: repo paths and message text are not protected config', () => {
  it.each([
    // the real incident (shape preserved, multi-line message)
    `git add src/judge src/lib.ts src/__tests__/judge.test.ts docs/judge-prompt.md && git commit -q -m "feat(sbot): judge I/O schema for passbook
v2 (P3) — CLI-neutral window in, input/cancel-reply/escalate out

- cache (evict on failed outcome); confirm/judge model tiers via ~/.ist/sbot/config.json judge.*"`,
    `cd ${REPO} && git add -A && git commit -m "write ~/.ist/smon/passbook.json docs"`,
    `git commit --message="mentions ~/.ist/sbot/config.json"`,
    `git -C ${REPO} commit -q -m 'tweak ~/.ist/smon defaults'`,
    `gh pr create --title "x" --body "edit ~/.ist/sbot/config.json by hand"`,
    `imessenger send smon-mgr "[COMPLETE] wrote ~/.ist/smon/analysis-1009/approval.md"`,
    `git add ${REPO}/src/judge.ts`,
    `cat ${REPO}/package.json`,
  ])('%s → not guarded', (cmd) => {
    expect(guard(cmd)).toBeNull()
  })

  it.each([
    `echo x > ~/.ist/sbot/config.json`,
    `cp a.json ${HOME}/.ist/smon/passbook.json`,
    `git -C ~/.ist/smon init`,
    `node -e "require('fs').writeFileSync('${HOME}/.ist/sbot/config.json','{}')"`,
    `git commit -F ~/.ist/sbot/msg.txt`, // -F is a file path, not message text
    `imessenger send smon-mgr x && echo y > ~/.ist/smon/x`,
  ])('%s → still guarded', (cmd) => {
    expect(guard(cmd)).not.toBeNull()
  })
})

describe('messageWords', () => {
  it.each<[string, string[], string[]]>([
    ['git', ['commit', '-q', '-m', 'msg one'], ['msg one']],
    ['git', ['commit', '--message=msg'], ['--message=msg']],
    ['git', ['commit', '-mmsg'], ['-mmsg']],
    ['git', ['commit', '-F', 'f.txt'], []],
    ['gh', ['pr', 'create', '--title', 't', '--body', 'b'], ['t', 'b']],
    ['imessenger', ['send', 'mgr', 'hello world'], ['hello world']],
    ['imessenger', ['cancel', 'mgr'], []],
    ['ls', ['-la'], []],
  ])('%s %j', (bin, args, want) => {
    expect([...messageWords(bin, args)]).toEqual(want)
  })
})
