/**
 * codex-cli 0.162 defaults + caller (extraArgs) precedence. codex rejects repeated flags
 * ("cannot be used multiple times") and conflicting ones, so a caller override must REMOVE the
 * matching default rather than append a second copy.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CodexCliHost } from '../CodexCliHost'

const TMP = path.join(os.tmpdir(), `codex-defaults-${process.pid}`)
beforeAll(() => { process.env.IST_CODEX_PROMPT_DIR = TMP })
afterAll(() => {
  delete process.env.IST_CODEX_PROMPT_DIR
  fs.rmSync(TMP, { recursive: true, force: true })
})

const h = new CodexCliHost()
const count = (argv: string[], v: string) => argv.filter((a) => a === v).length
const both = (extraArgs: string[], permissionMode = 'default') => {
  const opts = { extraArgs, profile: { name: 'p', permissionMode } }
  return [h.buildArgs(opts), h.buildCommand(opts).split(' ')]
}

describe('codex 0.162 defaults', () => {
  it('never emits --full-auto (removed in 0.162 → fatal "unexpected argument")', () => {
    for (const mode of ['bypassPermissions', 'default', 'full', undefined]) {
      expect(h.buildArgs({ profile: { name: 'p', permissionMode: mode } })).not.toContain('--full-auto')
    }
  })

  it('--no-daemon and inline TUI (tui.alternate_screen=never) by default', () => {
    for (const argv of both([])) {
      expect(argv).toContain('--no-daemon')
      expect(argv[argv.indexOf('tui.alternate_screen=never') - 1]).toBe('-c')
    }
  })

  it('no argv element contains win32 .cmd metacharacters for default flags (ADR-002)', () => {
    const argv = h.buildArgs({ profile: { name: 'p', permissionMode: 'bypassPermissions' } })
    for (const a of argv.slice(0, -1)) {
      if (a === path.join(os.homedir(), '.ist')) continue
      expect(a).not.toMatch(/[&|<>^%!"()\s]/)
    }
  })
})

describe('caller extraArgs win over defaults', () => {
  it.each([
    [['--no-daemon'], '--no-daemon'],
    [['--no-alt-screen'], '--no-alt-screen'],
  ])('%j → flag appears exactly once', (extra, flag) => {
    for (const argv of both(extra)) expect(count(argv, flag)).toBe(1)
  })

  it('--no-alt-screen drops our tui.alternate_screen default', () => {
    for (const argv of both(['--no-alt-screen'])) expect(argv).not.toContain('tui.alternate_screen=never')
  })

  it.each([
    [['-c', 'tui.alternate_screen=always']],
    [['--config', 'tui.alternate_screen=auto']],
    [['--config=tui.alternate_screen=auto']],
    [['-ctui.alternate_screen=auto']],
  ])('%j overrides alternate_screen', (extra) => {
    for (const argv of both(extra)) expect(argv).not.toContain('tui.alternate_screen=never')
  })

  it('--remote drops --no-daemon (codex: "--no-daemon cannot be used with --remote")', () => {
    for (const argv of both(['--remote', 'unix://'])) expect(argv).not.toContain('--no-daemon')
  })

  it.each([
    [['-a', 'never'], 'never'],
    [['--ask-for-approval', 'never'], 'never'],
    [['--ask-for-approval=on-request'], undefined],
  ])('%j → single approval policy, the caller\'s', (extra, val) => {
    for (const argv of both(extra, 'default')) {
      const n = argv.filter((a) => a === '-a' || a.startsWith('--ask-for-approval')).length
      expect(n).toBe(1)
      if (val) expect(argv[argv.length - 1]).toBe(val)
      expect(argv).not.toContain('on-request') // our default dropped (caller form '=on-request' is one token)
    }
  })

  it('-s/--sandbox from caller replaces ours', () => {
    for (const argv of both(['-s', 'danger-full-access'])) {
      expect(argv).not.toContain('--sandbox')
      expect(argv).not.toContain('workspace-write')
      expect(argv).toContain('--ask-for-approval') // approval default kept
    }
  })

  it.each([['--dangerously-bypass-approvals-and-sandbox'], ['--approve-for-me']])(
    '%s conflicts with -a/-s → both defaults dropped', (flag) => {
      for (const argv of both([flag], 'bypassPermissions')) {
        expect(argv).not.toContain('--ask-for-approval')
        expect(argv).not.toContain('--sandbox')
        expect(argv[argv.length - 1]).toBe(flag)
      }
    })

  it('caller -c sandbox_workspace_write.network_access=false replaces ours', () => {
    for (const argv of both(['-c', 'sandbox_workspace_write.network_access=false'])) {
      expect(argv).not.toContain('sandbox_workspace_write.network_access=true')
    }
  })

  it('caller -c model_instructions_file=... skips our prompt file', () => {
    const argv = h.buildArgs({
      sessionName: 'caller-prompt',
      extraArgs: ['-c', 'model_instructions_file=/x.md'],
      profile: { name: 'p', systemPrompt: 'hi' }
    })
    expect(argv.filter((a) => a.startsWith('model_instructions_file=')).length).toBe(1)
    expect(fs.existsSync(path.join(TMP, 'caller-prompt.md'))).toBe(false)
  })

  it('unrelated extraArgs keep all defaults and go last verbatim', () => {
    const argv = h.buildArgs({ extraArgs: ['--model', 'o3', '--', '-a'] })
    expect(argv).toContain('--no-daemon')
    expect(argv).toContain('--ask-for-approval') // tokens after "--" are not flags
    expect(argv.slice(-4)).toEqual(['--model', 'o3', '--', '-a'])
  })
})
