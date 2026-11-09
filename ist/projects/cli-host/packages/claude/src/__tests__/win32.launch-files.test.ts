/**
 * (B) + (D) win32 launch files: system prompt / append prompt / permissions go
 * through a private mkdtemp dir instead of argv. Platform is stubbed, so this runs
 * on any OS (POSIX mode bits are only asserted off-Windows).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ClaudeCliHost, LAUNCH_DIR_PREFIX, DEFAULT_SETTINGS_ENV } from '../ClaudeCliHost'

const ENV = { CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '1', CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1' }

/** Characters that are unsafe in argv once cmd.exe /c may be involved. */
const RISKY = /[\s"'`%^&|<>!]/

const PROMPT = 'Hi {{SESSION_NAME}} — "quoted" \'single\' 100% ^caret & | < > !bang\r\nnext line\n한글'
const ALLOW = ['Read', 'Bash(git log:*)', 'Bash(post auth status:*)', 'Bash(echo "a b":*)']
const DENY = ["Write(it's here)"]

let root: string
let h: ClaudeCliHost

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-test-'))
  h = new ClaudeCliHost({ platform: 'win32', tmpRoot: root })
})
afterEach(() => {
  h.releaseTempFiles('*')
  fs.rmSync(root, { recursive: true, force: true })
})

const valueOf = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1]

describe('win32 buildArgs → launch files', () => {
  it('--system-prompt → --system-prompt-file with exact content, UTF-8 without BOM', () => {
    const argv = h.buildArgs({ sessionId: 's1', sessionName: 'sesh', profile: { name: 't', systemPrompt: PROMPT } })
    expect(argv).not.toContain('--system-prompt')
    const file = valueOf(argv, '--system-prompt-file')
    expect(path.isAbsolute(file)).toBe(true)
    const bytes = fs.readFileSync(file)
    expect([...bytes.subarray(0, 3)]).not.toEqual([0xef, 0xbb, 0xbf])
    expect(bytes.toString('utf8')).toBe(PROMPT.replace('{{SESSION_NAME}}', 'sesh'))
  })

  it.skipIf(process.platform === 'win32')('dir is 0700 and files are 0600', () => {
    const argv = h.buildArgs({ sessionId: 's1', profile: { name: 't', systemPrompt: 'x', permissions: { allow: ALLOW } } })
    const file = valueOf(argv, '--system-prompt-file')
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700)
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.statSync(valueOf(argv, '--settings')).mode & 0o777).toBe(0o600)
  })

  it('1:1 mapping: extraArgs --append-system-prompt → --append-system-prompt-file (append kept separate from replace)', () => {
    const argv = h.buildArgs({
      profile: { name: 't', systemPrompt: 'REPLACE' },
      extraArgs: ['--verbose', '--append-system-prompt', 'APPEND & more', '--model', 'm']
    })
    expect(argv).not.toContain('--append-system-prompt')
    expect(fs.readFileSync(valueOf(argv, '--system-prompt-file'), 'utf8')).toBe('REPLACE')
    expect(fs.readFileSync(valueOf(argv, '--append-system-prompt-file'), 'utf8')).toBe('APPEND & more')
    expect(argv.slice(-3)).toEqual(['--verbose', '--model', 'm'])
  })

  it('allow/deny patterns go to settings.json (permissions) verbatim', () => {
    const argv = h.buildArgs({ profile: { name: 't', permissions: { allow: ALLOW, deny: DENY } } })
    expect(argv).not.toContain('--allowed-tools')
    expect(argv).not.toContain('--disallowed-tools')
    expect(JSON.parse(fs.readFileSync(valueOf(argv, '--settings'), 'utf8'))).toEqual({ env: ENV, permissions: { allow: ALLOW, deny: DENY } })
  })

  it('caller --settings file: merged into ONE settings.json — every key kept, allow/deny unioned + deduped', () => {
    const caller = path.join(root, 'caller settings.json')
    fs.writeFileSync(caller, JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }] },
      env: { FOO: '1' },
      model: 'm',
      permissions: { allow: ['Bash(echo zq81:*)', 'Read'], deny: ['Bash(curl:*)'], ask: ['Edit'], defaultMode: 'plan', additionalDirectories: ['/x'] }
    }))
    const argv = h.buildArgs({
      profile: { name: 't', permissions: { allow: ['Read', 'Bash(git log:*)'], deny: ['Bash(echo zq81:*)'] } },
      extraArgs: ['--settings', caller, '--verbose']
    })
    expect(argv.filter((a) => a === '--settings')).toHaveLength(1)
    expect(argv).not.toContain(caller)
    expect(argv).not.toContain('--allowed-tools')
    expect(argv).not.toContain('--disallowed-tools')
    expect(argv.at(-1)).toBe('--verbose')
    const merged = JSON.parse(fs.readFileSync(valueOf(argv, '--settings'), 'utf8'))
    expect(merged).toEqual({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }] },
      env: { ...ENV, FOO: '1' },
      model: 'm',
      permissions: {
        allow: ['Bash(echo zq81:*)', 'Read', 'Bash(git log:*)'],
        deny: ['Bash(curl:*)', 'Bash(echo zq81:*)'], // caller allows it, profile deny is still there
        ask: ['Edit'],
        defaultMode: 'plan',
        additionalDirectories: ['/x']
      }
    })
  })

  it('caller --settings inline JSON is merged too; caller file is never modified', () => {
    const argv = h.buildArgs({
      profile: { name: 't', permissions: { deny: ['Write(*)'] } },
      extraArgs: ['--settings', '{"statusLine":{"type":"command","command":"x"}}']
    })
    expect(JSON.parse(fs.readFileSync(valueOf(argv, '--settings'), 'utf8'))).toEqual({
      statusLine: { type: 'command', command: 'x' },
      env: ENV,
      permissions: { deny: ['Write(*)'] }
    })
  })

  it('caller --settings without profile permissions still moves into the private file (argv stays clean)', () => {
    const argv = h.buildArgs({ profile: { name: 't' }, extraArgs: ['--settings', '{"model":"m"}'] })
    expect(JSON.parse(fs.readFileSync(valueOf(argv, '--settings'), 'utf8'))).toEqual({ model: 'm', env: ENV })
  })

  it.each([
    ['invalid JSON file', () => { const f = path.join(root, 'bad.json'); fs.writeFileSync(f, '{nope'); return f }, /not valid JSON/],
    ['missing file', () => path.join(root, 'absent.json'), /cannot read --settings file/],
    ['non-object JSON', () => '[1]', /must be a JSON object/],
    ['permissions.deny not string[]', () => '{"permissions":{"deny":"Bash"}}', /permissions\.deny" must be an array of strings/]
  ])('caller --settings %s → clear Error, nothing written', (_n, make, re) => {
    expect(() => h.buildArgs({ profile: { name: 't', permissions: { deny: ['Write(*)'] } }, extraArgs: ['--settings', make()] })).toThrow(re)
    expect(h.getTempDirs()).toEqual([])
    expect(fs.readdirSync(root).filter((n) => n.startsWith(LAUNCH_DIR_PREFIX))).toEqual([])
  })

  it('two caller --settings → Error (claude would keep only the last)', () => {
    expect(() => h.buildArgs({ extraArgs: ['--settings', '{}', '--settings', '{}'] })).toThrow(/more than one --settings/)
  })

  it('no prompt and no permissions → still ONE settings.json carrying the default env', () => {
    const argv = h.buildArgs({ sessionId: 's', profile: { name: 't', permissionMode: 'plan' } })
    expect(argv.slice(0, 5)).toEqual(['claude', '--session-id', 's', '--permission-mode', 'plan'])
    expect(argv[5]).toBe('--settings')
    expect(argv).toHaveLength(7)
    expect(JSON.parse(fs.readFileSync(argv[6], 'utf8'))).toEqual({ env: ENV })
    expect(h.getTempDirs()).toEqual([path.dirname(argv[6])])
  })

  it('bare buildArgs({}) → settings.json with default env only', () => {
    const argv = h.buildArgs({})
    expect(argv.slice(0, 2)).toEqual(['claude', '--settings'])
    expect(JSON.parse(fs.readFileSync(argv[2], 'utf8'))).toEqual({ env: ENV })
  })

  it('caller env: same key keeps the caller value, other default keys still added', () => {
    const argv = h.buildArgs({ extraArgs: ['--settings', '{"env":{"CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN":"0","X":"y"}}'] })
    expect(JSON.parse(fs.readFileSync(valueOf(argv, '--settings'), 'utf8')).env).toEqual({
      CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '0',
      CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1',
      X: 'y'
    })
  })

  it('caller env that is not an object → clear Error', () => {
    expect(() => h.buildArgs({ extraArgs: ['--settings', '{"env":"x"}'] })).toThrow(/"env" must be an object/)
  })

  it('DEFAULT_SETTINGS_ENV is the exported SSOT', () => {
    expect(DEFAULT_SETTINGS_ENV).toEqual(ENV)
    expect(Object.isFrozen(DEFAULT_SETTINGS_ENV)).toBe(true)
  })
})

describe('win32 lifecycle', () => {
  const opts = { sessionId: 's1', profile: { name: 't', systemPrompt: 'P' } }

  it('releaseTempFiles(sessionId) removes the dir; other sessions untouched', () => {
    const a = path.dirname(valueOf(h.buildArgs(opts), '--system-prompt-file'))
    const b = path.dirname(valueOf(h.buildArgs({ ...opts, sessionId: 's2' }), '--system-prompt-file'))
    h.releaseTempFiles('s1')
    expect(fs.existsSync(a)).toBe(false)
    expect(fs.existsSync(b)).toBe(true)
    expect(h.getTempDirs()).toEqual([b])
  })

  it('rebuilding argv for the same session replaces (not leaks) the previous dir', () => {
    const a = path.dirname(valueOf(h.buildArgs(opts), '--system-prompt-file'))
    const b = path.dirname(valueOf(h.buildArgs(opts), '--system-prompt-file'))
    expect(fs.existsSync(a)).toBe(false)
    expect(h.getTempDirs()).toEqual([b])
  })

  it('ensureLaunchFiles rewrites a vanished file (pre-spawn check)', () => {
    const file = valueOf(h.buildArgs(opts), '--system-prompt-file')
    fs.rmSync(path.dirname(file), { recursive: true })
    h.ensureLaunchFiles('s1')
    expect(fs.readFileSync(file, 'utf8')).toBe('P')
  })

  it('ensureLaunchFiles throws a clear error naming the path when rewrite is impossible', () => {
    const file = valueOf(h.buildArgs(opts), '--system-prompt-file')
    const dir = path.dirname(file)
    fs.rmSync(dir, { recursive: true })
    fs.writeFileSync(dir, 'blocker') // a FILE where the dir must be → mkdir fails
    expect(() => h.ensureLaunchFiles('s1')).toThrow(/launch file missing.*system-prompt\.md/)
  })

  it('ensureLaunchFiles also rewrites a vanished settings.json', () => {
    const argv = h.buildArgs({ sessionId: 's1', profile: { name: 't', permissions: { deny: ['Write(*)'] } } })
    const file = valueOf(argv, '--settings')
    fs.rmSync(file)
    h.ensureLaunchFiles('s1')
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ env: ENV, permissions: { deny: ['Write(*)'] } })
  })

  it('NO process-exit hook is registered (launcher may exit before claude reads the files)', () => {
    const before = process.listenerCount('exit')
    h.buildArgs(opts)
    h.buildArgs({ ...opts, sessionId: 's2' })
    expect(process.listenerCount('exit')).toBe(before)
  })

  it('stale sweep: next buildArgs removes ist-claude-sp-* dirs older than staleAfterMs, keeps fresh/own/other names', () => {
    const old = new Date(Date.now() - 25 * 3600 * 1000)
    const stale = path.join(root, `${LAUNCH_DIR_PREFIX}stale1`)
    const fresh = path.join(root, `${LAUNCH_DIR_PREFIX}fresh1`)
    const foreign = path.join(root, 'someone-else-old')
    for (const d of [stale, fresh, foreign]) fs.mkdirSync(d)
    fs.writeFileSync(path.join(stale, 'system-prompt.md'), 'x')
    fs.utimesSync(stale, old, old)
    fs.utimesSync(foreign, old, old)
    const mine = path.dirname(valueOf(h.buildArgs(opts), '--system-prompt-file'))
    fs.utimesSync(mine, old, old) // own live dir, even if old, is never swept by its owner
    h.buildArgs({ ...opts, sessionId: 's2' })
    expect(fs.existsSync(stale)).toBe(false)
    expect(fs.existsSync(fresh)).toBe(true)
    expect(fs.existsSync(foreign)).toBe(true)
    expect(fs.existsSync(mine)).toBe(true)
  })

  it('ensureLaunchFiles is a no-op for an unknown session', () => {
    expect(() => h.ensureLaunchFiles('nope')).not.toThrow()
  })

  it('a failed mkdtemp leaves nothing behind and throws', () => {
    const bad = new ClaudeCliHost({ platform: 'win32', tmpRoot: path.join(root, 'missing', 'deeper') })
    expect(() => bad.buildArgs(opts)).toThrow()
    expect(bad.getTempDirs()).toEqual([])
    expect(fs.readdirSync(root)).toEqual([])
  })
})

describe('(D) win32: zero risky characters left in argv', () => {
  it('profile prompt + quoted/spaced tool patterns + append prompt → argv is clean', () => {
    const argv = h.buildArgs({
      sessionId: '6f1c2a9e-1b2c-4d3e-8f90-123456789abc',
      sessionName: 'sesh',
      profile: { name: 't', systemPrompt: PROMPT, permissionMode: 'acceptEdits', permissions: { allow: ALLOW, deny: DENY } },
      extraArgs: ['--append-system-prompt', 'append "x" & y']
    })
    const offenders = argv.filter((a) => RISKY.test(a))
    expect(offenders).toEqual([])
  })
})
