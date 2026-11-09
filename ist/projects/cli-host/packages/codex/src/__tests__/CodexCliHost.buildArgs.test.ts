/**
 * REAL-SPAWN + REAL-FS test — CodexCliHost.buildArgs() (moved from adapters-codex, expectations unchanged) and prompt-file path-traversal hardening.
 *
 * Owner policy: real over mock-theater. These tests use a REAL temp cache dir (via the
 * IST_CODEX_PROMPT_DIR override) and REAL fs writes — no fs mocking — so they actually confirm:
 *   - buildArgs emits a spawn-clean argv (verified by a real node spawn),
 *   - the `-c model_instructions_file=<path>` value is unquoted,
 *   - and (security) an untrusted sessionName cannot write outside the cache dir.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CodexCliHost } from '../CodexCliHost'

// Redirect the codex prompt cache to a REAL temp dir for the whole file (no ~/.ist pollution).
const TMP_CACHE = path.join(os.tmpdir(), `codex-cache-${process.pid}-buildargs`)
const ECHO = path.join(os.tmpdir(), `argv-echo-codex-${process.pid}.cjs`)
beforeAll(() => {
  process.env.IST_CODEX_PROMPT_DIR = TMP_CACHE
  fs.writeFileSync(ECHO, 'process.stdout.write("ARGV_JSON="+JSON.stringify(process.argv.slice(2)))')
})
afterAll(() => {
  delete process.env.IST_CODEX_PROMPT_DIR
  try { fs.unlinkSync(ECHO) } catch { /* ignore */ }
  try { fs.rmSync(TMP_CACHE, { recursive: true, force: true }) } catch { /* ignore */ }
})

function spawnAndReadArgv(args: string[]): string[] {
  const r = spawnSync(process.execPath, [ECHO, ...args], { encoding: 'utf8' })
  const m = r.stdout.match(/ARGV_JSON=(.*)$/s)
  if (!m) throw new Error('no ARGV_JSON: ' + r.stdout + r.stderr)
  return JSON.parse(m[1])
}
function fileFromArgv(argv: string[]): string {
  return argv[argv.indexOf('-c') + 1].slice('model_instructions_file='.length)
}

describe('CodexCliHost.buildArgs — real spawn', () => {
  const adapter = new CodexCliHost()

  it('writes the prompt file and passes -c model_instructions_file=<path> UNQUOTED', () => {
    const argv = adapter.buildArgs({
      sessionName: 'codex-ut-demo',
      profile: { name: 'p', systemPrompt: 'be concise & precise' },
    })
    expect(argv[0]).toBe('codex')
    const cVal = argv[argv.indexOf('-c') + 1]
    expect(cVal.startsWith('model_instructions_file=')).toBe(true)
    expect(cVal).not.toContain('"') // unquoted (vs buildCommand's shell form)
    const filePath = fileFromArgv(argv)
    expect(fs.existsSync(filePath)).toBe(true) // REAL file
    expect(fs.readFileSync(filePath, 'utf-8')).toBe('be concise & precise')
  })

  it('bypassPermissions → --ask-for-approval never (no --full-auto: removed in codex 0.162)', () => {
    const argv = adapter.buildArgs({ profile: { name: 'p', permissionMode: 'bypassPermissions' } })
    expect(argv).not.toContain('--full-auto')
    expect(argv[argv.indexOf('--ask-for-approval') + 1]).toBe('never')
    expect(argv[argv.indexOf('--sandbox') + 1]).toBe('workspace-write')
    expect(argv).not.toContain('on-request')
  })

  it('no profile → approval-required argv (on-request + workspace-write + ~/.ist writable + network_access)', () => {
    expect(adapter.buildArgs({})).toEqual([
      'codex', '--no-daemon', '-c', 'tui.alternate_screen=never', '--ask-for-approval', 'on-request', '--sandbox', 'workspace-write',
      '--add-dir', path.join(os.homedir(), '.ist'),
      '-c', 'sandbox_workspace_write.network_access=true'
    ])
  })

  it('default/non-bypass permissionMode → approval flags in argv', () => {
    const argv = adapter.buildArgs({ profile: { name: 'p', permissionMode: 'default' } })
    expect(argv).toContain('--ask-for-approval')
    expect(argv).toContain('on-request')
    expect(argv).toContain('--sandbox')
    expect(argv).toContain('workspace-write')
    expect(argv).not.toContain('--full-auto')
  })

  it('non-bypass mode → ~/.ist added as a writable dir via --add-dir (so isesh start can write ~/.ist/sesh)', () => {
    const argv = adapter.buildArgs({ profile: { name: 'p', permissionMode: 'default' } })
    const i = argv.indexOf('--add-dir')
    expect(i).toBeGreaterThan(-1)
    expect(argv[i + 1]).toBe(path.join(os.homedir(), '.ist'))
    // it must appear only in the workspace-write branch, after --sandbox workspace-write
    expect(i).toBeGreaterThan(argv.indexOf('workspace-write'))
  })

  it('non-bypass mode → network_access enabled via -c (tmux unix-socket connect() under workspace-write)', () => {
    const argv = adapter.buildArgs({ profile: { name: 'p', permissionMode: 'default' } })
    const i = argv.indexOf('sandbox_workspace_write.network_access=true')
    expect(i).toBeGreaterThan(-1)
    expect(argv[i - 1]).toBe('-c')
    // must sit after the --add-dir line in the workspace-write branch
    expect(i).toBeGreaterThan(argv.indexOf('--add-dir'))
  })

  it('bypassPermissions keeps --add-dir ~/.ist + network_access (same workspace-write sandbox)', () => {
    const argv = adapter.buildArgs({ profile: { name: 'p', permissionMode: 'bypassPermissions' } })
    expect(argv[argv.indexOf('--add-dir') + 1]).toBe(path.join(os.homedir(), '.ist'))
    expect(argv).toContain('sandbox_workspace_write.network_access=true')
  })

  it('REAL SPAWN: the -c value stays one intact element', () => {
    const argv = adapter.buildArgs({ sessionName: 'codex-ut-spawn', profile: { name: 'p', systemPrompt: 'x' } })
    const received = spawnAndReadArgv(argv.slice(1))
    expect(received).toEqual(argv.slice(1))
    expect(received[received.indexOf('-c') + 1].startsWith('model_instructions_file=')).toBe(true)
  })

  it('buildCommand() UNCHANGED — still quotes model_instructions_file', () => {
    const cmd = adapter.buildCommand({ sessionName: 'codex-ut-cmd', profile: { name: 'p', systemPrompt: 'y' } })
    expect(cmd.startsWith('codex ')).toBe(true)
    expect(cmd).toMatch(/-c model_instructions_file="[^"]+"/) // shell-quoted form preserved
  })
})

describe('CodexCliHost — prompt-file path traversal hardening (REAL fs)', () => {
  const adapter = new CodexCliHost()

  it('valid sessionName → real file written INSIDE the cache dir, verbatim name', () => {
    const argv = adapter.buildArgs({ sessionName: 'valid-name_1.2', profile: { name: 'p', systemPrompt: 'hello' } })
    const fp = fileFromArgv(argv)
    expect(fp).toBe(path.join(TMP_CACHE, 'valid-name_1.2.md')) // normal name UNCHANGED
    expect(fs.existsSync(fp)).toBe(true)
    expect(fs.readFileSync(fp, 'utf-8')).toBe('hello')
  })

  it.each([
    ['../../../etc/pwn', 'traversal up'],
    ['a/b/c', 'nested slashes'],
    ['..\\..\\win-pwn', 'backslash traversal'],
    ['..', 'dot-dot'],
    ['/abs/pwn', 'absolute path'],
    ['foo/../../bar', 'mixed'],
  ])('untrusted sessionName %s (%s) → file CANNOT escape the cache dir', (evil) => {
    const argv = adapter.buildArgs({ sessionName: evil, profile: { name: 'p', systemPrompt: 'x' } })
    const resolved = path.resolve(fileFromArgv(argv))
    // The written file is a single segment directly inside the cache dir — no escape.
    expect(path.dirname(resolved)).toBe(path.resolve(TMP_CACHE))
    expect(resolved.startsWith(path.resolve(TMP_CACHE) + path.sep)).toBe(true)
    expect(fs.existsSync(resolved)).toBe(true)
    // and nothing was created in the cache dir's PARENT (would indicate traversal)
    const parent = path.dirname(path.resolve(TMP_CACHE))
    expect(fs.existsSync(path.join(parent, 'pwn'))).toBe(false)
    expect(fs.existsSync(path.join(parent, 'bar.md'))).toBe(false)
  })

  it('buildCommand() is hardened identically (REAL fs)', () => {
    const cmd = adapter.buildCommand({ sessionName: '../../escape', profile: { name: 'p', systemPrompt: 'y' } })
    const fp = cmd.match(/model_instructions_file="([^"]+)"/)![1]
    expect(path.dirname(path.resolve(fp))).toBe(path.resolve(TMP_CACHE))
    expect(fs.existsSync(fp)).toBe(true)
  })

  it('sanitized traversal names still produce a .md file (basename kept, separators neutralized)', () => {
    const argv = adapter.buildArgs({ sessionName: 'a/b/weird name!.md', profile: { name: 'p', systemPrompt: 'z' } })
    const fp = fileFromArgv(argv)
    // basename('a/b/weird name!.md') = 'weird name!.md' → whitelist → 'weird_name_.md' + '.md'
    expect(path.basename(fp)).toBe('weird_name_.md.md')
    expect(fs.existsSync(fp)).toBe(true)
  })
})
