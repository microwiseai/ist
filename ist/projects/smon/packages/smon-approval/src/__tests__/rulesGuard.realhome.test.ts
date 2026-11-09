import { describe, it, expect } from 'vitest'
import type { PermissionRequest } from '@ist/sbot'
import { rulesGuard, isProtectedConfigPath, mentionsProtected } from '../rulesGuard.js'

// FP 2026-10-09 escalations/smon-mgr-a-cli-20261009-085217-013.txt:
// `cp ~/.ist/sbot/config.json $SP/mighome/.ist/sbot/` (a scratchpad fake home)
// was DENY'd as a config write. Only the REAL $HOME/.ist/{smon,sbot} (and what
// physically resolves into it) is protected — never a path-string substring.

const HOME = '/home/u'
const SP = '/tmp/claude-1000/-home-u-proj-smon-cli/aeb35f9d-4bd1-43cf-830d-86b2b85edf8b/scratchpad'
const req = (type: PermissionRequest['type'], target: string): PermissionRequest =>
  ({ type, action: type === 'bash' ? 'execute' : type, target, fullMatch: target, isQuestion: true })
const links: Record<string, string> = { [`${SP}/link`]: `${HOME}/.ist/smon`, [`${SP}/link/a.json`]: `${HOME}/.ist/smon/a.json` }
const realpath = (p: string) => links[p] ?? p
const guard = (cmd: string) => rulesGuard(req('bash', cmd), { home: HOME, realpath })

describe('isProtectedConfigPath — real home only', () => {
  it.each<[string, { cwd?: string }, boolean]>([
    [`${HOME}/.ist/smon/passbook.json`, {}, true],
    ['~/.ist/sbot/config.json', {}, true],
    ['$HOME/.ist/smon', {}, true],
    [`${HOME}/.ist`, {}, true],
    ['/home/*/.ist/smon/x', {}, true], // glob may hit the real home
    ['$X/.ist/smon/x', {}, true], // unresolved prefix may be $HOME
    ['.ist/smon/x', {}, true], // unknown cwd may be $HOME
    ['../.ist/sbot/x', {}, true],
    ['.ist/smon/x', { cwd: HOME }, true],
    [`${SP}/mighome/.ist/sbot/`, {}, false],
    [`${SP}/mighome/.ist/smon/passbook.json`, {}, false],
    ['/other/home/.ist/smon/x', {}, false],
    ['mighome/.ist/smon/x', {}, false],
    ['.ist/smon/x', { cwd: SP }, false],
    [`${HOME}/manager24/projects/smon/packages/sbot/src/x.ts`, {}, false],
    [`${HOME}/.ist/profiles/x.md`, {}, false],
  ])('%s %o → %s', (p, o, want) => {
    expect(isProtectedConfigPath(p, { home: HOME, ...o })).toBe(want)
  })

  it('symlink into the real dir is protected when realpath is known', () => {
    expect(isProtectedConfigPath(`${SP}/link/a.json`, { home: HOME, realpath })).toBe(true)
    expect(isProtectedConfigPath(`${SP}/link/a.json`, { home: HOME })).toBe(false)
  })
})

describe('mentionsProtected', () => {
  it.each<[string, boolean]>([
    ["fs.writeFileSync('~/.ist/smon/x')", true],
    ["path.join(os.homedir(), '.ist', 'smon')", true],
    [`open('${HOME}/.ist/sbot/config.json','w')`, true],
    ["s|x|~/.ist/smon/y|", true],
    [`open('${SP}/mighome/.ist/sbot/config.json','w')`, false],
    ['cp a fake/.ist/smon/b', false],
  ])('%s → %s', (t, want) => {
    expect(mentionsProtected(t, HOME)).toBe(want)
  })
})

describe('rules-guard bash — fake homes are not guarded, the real one is', () => {
  it.each([
    `cp ${HOME}/.ist/sbot/config.json ${SP}/mighome/.ist/sbot/`,
    `mkdir -p ${SP}/mighome/.ist/smon ${SP}/mighome/.ist/sbot`,
    `cp ~/.ist/smon/allow-patterns.json ${SP}/mighome/.ist/smon/ && ls ${SP}/mighome/.ist/smon`,
    `rm -rf ${SP}/mighome/.ist/smon`,
    `cd ${SP} && cp ~/.ist/sbot/config.json mighome/.ist/sbot/`,
    `node -e "require('fs').writeFileSync('${SP}/mighome/.ist/sbot/config.json','{}')"`,
  ])('%s → not guarded', (cmd) => {
    expect(guard(cmd)).toBeNull()
  })

  it.each([
    `cp a.json ${HOME}/.ist/smon/passbook.json`,
    `cp a.json ~/.ist/sbot/`,
    `rm -rf ~/.ist/smon`,
    `cd ${HOME} && cp a .ist/smon/b`,
    `cp a.json ${SP}/link/a.json`, // symlink into the real dir
    `node -e "require('fs').writeFileSync('${HOME}/.ist/sbot/config.json','{}')"`,
  ])('%s → still guarded', (cmd) => {
    expect(guard(cmd)).not.toBeNull()
  })

  it('Write tool: fake home file not guarded, real one is', () => {
    expect(rulesGuard(req('write', `${SP}/mighome/.ist/smon/passbook.json`), { home: HOME })).toBeNull()
    expect(rulesGuard(req('write', `${HOME}/.ist/smon/passbook.json`), { home: HOME })).not.toBeNull()
  })
})
