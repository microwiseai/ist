/**
 * Golden outputs, originally byte-identical to @ist/adapters-codex 0.6.1 (master 4c769f9).
 * 2026-11-04 (codex-cli 0.162) intentional deltas: + `--no-daemon -c tui.alternate_screen=never`
 * defaults; bypassPermissions `--full-auto` (removed upstream) → `--ask-for-approval never`
 * with the same workspace-write sandbox flags as the default mode.
 * Uses a REAL temp prompt dir via IST_CODEX_PROMPT_DIR (no ~/.ist writes).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CodexCliHost } from '../CodexCliHost'

const TMP = path.join(os.tmpdir(), `codex-golden-${process.pid}`)
const IST = path.join(os.homedir(), '.ist')
const DEFAULTS = '--no-daemon -c tui.alternate_screen=never'
const APPROVAL = `--ask-for-approval on-request --sandbox workspace-write --add-dir ${IST} -c sandbox_workspace_write.network_access=true`

beforeAll(() => { process.env.IST_CODEX_PROMPT_DIR = TMP })
afterAll(() => {
  delete process.env.IST_CODEX_PROMPT_DIR
  fs.rmSync(TMP, { recursive: true, force: true })
})

const FULL = {
  sessionId: 'sid-1',
  sessionName: 'sesh',
  extraArgs: ['--verbose'],
  profile: {
    name: 't',
    systemPrompt: "Hi {{SESSION_NAME}}, don't",
    permissionMode: 'full',
    model: 'm1',
    permissions: { allow: ['Bash(*)'], deny: ['Write(*)'] }
  }
}

describe('golden (adapters-codex 0.6.1 + codex-cli 0.162 deltas)', () => {
  const h = new CodexCliHost()

  it('buildCommand', () => {
    expect(h.buildCommand({})).toBe(`codex ${DEFAULTS} ${APPROVAL}`)
    expect(h.buildCommand(FULL)).toBe(
      `codex -c model_instructions_file="${path.join(TMP, 'sesh.md')}" ${DEFAULTS} ${APPROVAL} --verbose`
    )
    expect(fs.readFileSync(path.join(TMP, 'sesh.md'), 'utf-8')).toBe("Hi sesh, don't")
    expect(h.buildCommand({ profile: { name: 't', permissionMode: 'bypassPermissions' }, sessionId: 's' })).toBe(
      `codex ${DEFAULTS} ${APPROVAL.replace('on-request', 'never')}`
    )
  })

  it('buildArgs', () => {
    expect(h.buildArgs({})).toEqual(['codex', ...DEFAULTS.split(' '), ...APPROVAL.split(' ')])
    expect(h.buildArgs(FULL)).toEqual([
      'codex', '-c', `model_instructions_file=${path.join(TMP, 'sesh.md')}`, ...DEFAULTS.split(' '), ...APPROVAL.split(' '), '--verbose'
    ])
  })

  it('display / session / features / install hint', () => {
    expect(h.getDisplayConfig()).toEqual({ icon: '◇', statusBarColor: 'cyan', statusBarLabel: 'Codex' })
    expect(h.displayName).toBe('OpenAI Codex')
    expect(h.command).toBe('codex')
    expect(h.defaultArgs).toEqual([])
    expect(h.getSessionIdArg()).toBeUndefined()
    expect(h.supportsFeature('system-prompt')).toBe(true)
    expect(h.supportsFeature('model-selection')).toBe(true)
    expect(h.supportsFeature('session-id')).toBe(false)
    expect(h.getInstallHint()).toBeUndefined()
  })

  it('generateSessionId returns a UUID', async () => {
    expect(await h.generateSessionId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  })
})
