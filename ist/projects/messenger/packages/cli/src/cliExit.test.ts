/**
 * End-to-end: the built CLI (dist/cli.js) exits with process.exit on every
 * path; the event-log line must still be written, exactly once, for each exit
 * code. tmux is a fake script on PATH; the detector server is unreachable.
 * Requires a build (`npm test` runs tsc first).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'child_process'
import { createHash } from 'crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

const CLI = resolve(__dirname, '..', 'dist', 'cli.js')
const CLI_VER: string = JSON.parse(readFileSync(resolve(__dirname, '..', 'package.json'), 'utf-8')).version

const FAKE_TMUX = `#!/bin/bash
D="$FAKE_TMUX_DIR"
echo "$*" >> "$D/calls"
cmd=$1; shift
tgt=""
while [ $# -gt 0 ]; do case "$1" in -t) tgt="$2"; shift 2;; *) shift;; esac; done
tgt=\${tgt#=}; tgt=\${tgt%:}
case $cmd in
  has-session) grep -qx -- "$tgt" "$D/sessions" ;;
  capture-pane) cat "$D/screen" ;;
  list-sessions) cat "$D/sessions" ;;
  display-message) exit 1 ;;
  *) exit 0 ;;
esac
`

const DIALOG = [
  ' Bash command',
  '   rm -rf build',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. No, and tell Claude what to do differently (esc)',
  '',
  ' Esc to cancel',
].join('\n')
const IDLE = '> \n  ? for shortcuts\n'

let root: string
let tmuxDir: string
let logDir: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'ist-msg-cli-e2e-'))
  const bin = join(root, 'bin')
  tmuxDir = join(root, 'tmux')
  logDir = join(root, 'log')
  mkdirSync(bin)
  mkdirSync(tmuxDir)
  writeFileSync(join(bin, 'tmux'), FAKE_TMUX)
  chmodSync(join(bin, 'tmux'), 0o755)
  writeFileSync(join(tmuxDir, 'sessions'), 'w\n')
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

function cli(args: string[], screen: string, input?: string) {
  writeFileSync(join(tmuxDir, 'screen'), screen)
  for (const f of existsSync(logDir) ? readdirSync(logDir) : []) rmSync(join(logDir, f))
  const env: NodeJS.ProcessEnv = {
    PATH: `${join(root, 'bin')}:${process.env.PATH}`,
    HOME: root,
    FAKE_TMUX_DIR: tmuxDir,
    DETECTION_SERVER: 'ws://127.0.0.1:9',
    IST_MESSENGER_EVENTLOG: '1',
    IST_MESSENGER_EVENTLOG_DIR: logDir,
  }
  // stdin is always a pipe here (empty unless `input` is given), never a terminal
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf-8', timeout: 20000, input: input ?? '' })
  const lines = (existsSync(logDir) ? readdirSync(logDir) : [])
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readFileSync(join(logDir, f), 'utf-8').split('\n').filter(Boolean))
    .map((l) => JSON.parse(l))
  return { code: r.status, lines, stderr: r.stderr, stdout: r.stdout }
}

const SUBMIT_TEXT = 'hello from submit'
const SUBMIT_SHA12 = createHash('sha256').update(SUBMIT_TEXT, 'utf-8').digest('hex').slice(0, 12)
const SEND_RETRY_VER: string = (() => {
  try { return JSON.parse(readFileSync(resolve(__dirname, '..', 'node_modules', '@ist', 'send-retry', 'package.json'), 'utf-8')).version } catch { return '0.0.0' }
})()
const HAS_SUBMIT = Number(SEND_RETRY_VER.split('.')[0]) > 0 || Number(SEND_RETRY_VER.split('.')[1]) >= 5

describe.skipIf(!existsSync(CLI))('built CLI: --version format (smon parses "<name> v<x.y.z>")', () => {
  it('dist/cli.js run directly (as the usage shim does) → "cli v<version>"', () => {
    const r = spawnSync(process.execPath, [CLI, '--version'], { encoding: 'utf-8' })
    expect(r.status).toBe(0)
    expect(r.stdout).toBe(`cli v${CLI_VER}\n`)
    for (const a of ['-v', 'version']) {
      expect(spawnSync(process.execPath, [CLI, a], { encoding: 'utf-8' }).stdout).toBe(`cli v${CLI_VER}\n`)
    }
  })
  it('through a symlink named imessenger (npm bin) → "imessenger v<version>"', () => {
    const link = join(root, 'imessenger')
    if (!existsSync(link)) symlinkSync(CLI, link)
    const r = spawnSync(process.execPath, [link, '--version'], { encoding: 'utf-8' })
    expect(r.stdout).toBe(`imessenger v${CLI_VER}\n`)
    expect(r.stdout).toMatch(/^\S+ v\d+\.\d+\.\d+\n$/)
  })
})

describe.skipIf(!existsSync(CLI))('built CLI: submit exit paths (no Enter reached)', () => {
  const cases: [string, string[], string, string | undefined, number, Record<string, unknown>][] = [
    ['no --text-stdin', ['submit', 'w'], IDLE, SUBMIT_TEXT, 1, { reason: 'bad-args', to: 'w' }],
    ['empty stdin', ['submit', 'w', '--text-stdin'], IDLE, undefined, 1, { reason: 'bad-args' }],
    ['sha-mismatch', ['submit', 'w', '--text-stdin', '--sha12', '000000000000'], IDLE, SUBMIT_TEXT, 1,
      { reason: 'sha-mismatch', keys: [], len: SUBMIT_TEXT.length, sha12: SUBMIT_SHA12 }],
    ['no-session', ['submit', 'nope', '--text-stdin'], IDLE, SUBMIT_TEXT, 1, { reason: 'no-session' }],
    ['dialog (CLI guard)', ['submit', 'w', '--text-stdin', '--sha12', SUBMIT_SHA12], DIALOG, SUBMIT_TEXT, 5,
      { reason: 'dialog-open', dialog: true, keys: [] }],
  ]
  for (const [name, args, screen, input, code, fields] of cases) {
    it(name, () => {
      writeFileSync(join(tmuxDir, 'calls'), '')
      const r = cli([...args, '--json'], screen, input)
      expect(r.code, r.stderr).toBe(code)
      expect(r.lines).toHaveLength(1)
      expect(r.lines[0]).toMatchObject({ v: 1, event: 'submit', via: 'cli', ok: false, cliVer: CLI_VER, ...fields })
      const out = r.stdout.trim().split('\n')
      expect(out).toHaveLength(1)
      expect(JSON.parse(out[0])).toMatchObject({ exit: code, reason: fields.reason })
      // nothing typed or pressed in the fake tmux
      expect(readFileSync(join(tmuxDir, 'calls'), 'utf-8')).not.toMatch(/^(send-keys|paste-buffer)/m)
    }, 30000)
  }

  it.skipIf(!HAS_SUBMIT)('unreadable input box (plain shell screen) → exit 1 unobservable, no Enter', () => {
    writeFileSync(join(tmuxDir, 'calls'), '')
    const r = cli(['submit', 'w', '--text-stdin', '--json'], IDLE, SUBMIT_TEXT)
    expect(r.code, r.stderr).toBe(1)
    expect(r.lines).toHaveLength(1)
    expect(r.lines[0]).toMatchObject({ event: 'submit', ok: false, reason: 'unobservable', keys: [] })
    expect(readFileSync(join(tmuxDir, 'calls'), 'utf-8')).not.toMatch(/^send-keys/m)
  }, 30000)
})

describe.skipIf(!existsSync(CLI))('built CLI: one line per command on every exit path', () => {
  const cases: [string, string[], string, number, Record<string, unknown>][] = [
    ['send ok (skip-verify)', ['send', 'w', 'hi', '--skip-verify', '--from', 'mgr', '--caller', 'smon'], IDLE, 0,
      { event: 'send', ok: true, stage: 'sent', attempts: 1, holds: 0, from: 'mgr', fromSrc: 'flag', caller: 'smon', callerSrc: 'flag', keys: ['Enter'], len: 2 }],
    ['send guard-blocked', ['send', 'w', 'hi'], DIALOG, 5, { event: 'send', ok: false, reason: 'guard-blocked', dialog: true }],
    ['send bad-args', ['send', 'w', 'hi', '--no-wait'], IDLE, 1, { event: 'send', ok: false, reason: 'bad-args' }],
    ['cancel no-session', ['cancel', 'nope'], IDLE, 1, { event: 'cancel', ok: false, reason: 'no-session', to: 'nope' }],
    ['cancel ok', ['cancel', 'w'], IDLE, 0, { event: 'cancel', ok: true, keys: ['Escape', 'Escape'] }],
    ['key no-dialog', ['key', 'w', '2'], IDLE, 7, { event: 'key', ok: false, reason: 'no-dialog', dialog: false }],
    ['key expect-mismatch', ['key', 'w', 'Enter', '--expect', 'Nope'], DIALOG, 8, { event: 'key', ok: false, reason: 'expect-mismatch', expectMatched: false }],
    ['key ok', ['key', 'w', '1', '--expect', 'Yes'], DIALOG, 0, { event: 'key', ok: true, dialog: true, expectMatched: true }],
    ['approve ok (numbered dialog → digit pressed as a key)', ['approve', 'w'], DIALOG, 0,
      { event: 'approve', ok: true, keys: ['1'], enterOmitted: true, dialogRecheck: 'same' }],
    ['approve option not on dialog → no-option', ['approve', 'w', '7'], DIALOG, 7, { event: 'approve', ok: false, reason: 'no-option' }],
    ['approve --force (no re-check) → 1 pressed, no Enter', ['approve', 'w', '--force'], IDLE, 0, { event: 'approve', ok: true, keys: ['1'], enterOmitted: true }],
    ['approve-key no-dialog', ['approve-key', 'w', 'y'], IDLE, 7, { event: 'approve-key', ok: false, reason: 'no-dialog' }],
  ]

  for (const [name, args, screen, code, fields] of cases) {
    it(name, () => {
      const r = cli(args, screen)
      expect(r.code, r.stderr).toBe(code)
      expect(r.lines).toHaveLength(1)
      expect(r.lines[0]).toMatchObject({ v: 1, via: 'cli', cliVer: CLI_VER, ...fields })
      expect(r.lines[0].ok).toBe(code === 0)
    }, 30000)
  }

  it("caller through execSync's /bin/sh -c parent → the @ist program above the shell", () => {
    // A fake @ist program that runs the CLI like smon-approval does: execSync('… approve …').
    // '; true' keeps sh from exec'ing the CLI directly, so the parent really is the shell.
    const pkgDir = join(root, 'node_modules', '@ist', 'fakecaller')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@ist/fakecaller', version: '1.2.3' }))
    writeFileSync(join(pkgDir, 'index.js'),
      `require('child_process').execSync(process.argv[2], { stdio: 'ignore' })\n`)
    writeFileSync(join(tmuxDir, 'screen'), IDLE)
    for (const f of existsSync(logDir) ? readdirSync(logDir) : []) rmSync(join(logDir, f))
    const cmd = `"${process.execPath}" "${CLI}" cancel w; true`
    spawnSync(process.execPath, [join(pkgDir, 'index.js'), cmd], {
      env: {
        PATH: `${join(root, 'bin')}:${process.env.PATH}`, HOME: root, FAKE_TMUX_DIR: tmuxDir,
        DETECTION_SERVER: 'ws://127.0.0.1:9', IST_MESSENGER_EVENTLOG: '1', IST_MESSENGER_EVENTLOG_DIR: logDir,
      },
      timeout: 20000,
    })
    const lines = readdirSync(logDir).filter((f) => f.endsWith('.jsonl'))
      .flatMap((f) => readFileSync(join(logDir, f), 'utf-8').split('\n').filter(Boolean)).map((l) => JSON.parse(l))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ event: 'cancel', ok: true, caller: 'fakecaller@1.2.3', callerSrc: 'parent', parentCmd: 'sh' })
  }, 30000)

  it('non-input commands write nothing', () => {
    const r = cli(['list'], IDLE)
    expect(r.code).toBe(0)
    expect(r.lines).toEqual([])
  })

  it('sig: prints the smon targetSig (same as smon-core), --json, usage → exit 1; no log line', () => {
    const a = spawnSync(process.execPath, [CLI, 'sig', 'echo\n  hi'], { encoding: 'utf-8' })
    expect(a.status).toBe(0)
    expect(a.stdout.trim()).toBe('ts1:0955c2ea80eae312') // smon-core denyWatch.test.ts literal
    const j = spawnSync(process.execPath, [CLI, 'sig', ' │ echo │ hi', '--json'], { encoding: 'utf-8' })
    expect(JSON.parse(j.stdout)).toEqual({ sig: 'ts1:0955c2ea80eae312', normalized: 'echohi' })
    const u = spawnSync(process.execPath, [CLI, 'sig'], { encoding: 'utf-8' })
    expect(u.status).toBe(1)
    expect(u.stderr).toContain('Usage: imessenger sig')
    expect(cli(['sig', 'x'], IDLE).lines).toEqual([])
  }, 30000)
})

describe.skipIf(!existsSync(CLI))('built CLI: send --file size limit (QA L5)', () => {
  it('a file over 1MB is refused from its size (stat), before reading or resolving: exit 1 bad-args', () => {
    const big = join(root, 'big.txt')
    writeFileSync(big, '')
    truncateSync(big, 2 * 1024 * 1024) // sparse: the size is what counts
    const r = cli(['send', 'w', '--file', big], '')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain(`file is ${2 * 1024 * 1024} bytes (max 1048576)`)
    expect(r.lines[0]).toMatchObject({ event: 'send', ok: false, reason: 'bad-args' })
  })
})
