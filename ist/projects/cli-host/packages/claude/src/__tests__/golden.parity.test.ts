/**
 * Byte-identical golden outputs captured from @ist/adapters-claude 0.2.5
 * ClaudeAdapter (pre-split). ClaudeCliHost must reproduce them exactly,
 * plus ONE `--settings` carrying DEFAULT_SETTINGS_ENV (0.1.2, intentional) placed
 * after the Claude-specific flags and before extraArgs.
 */
import { describe, it, expect } from 'vitest'
import { ClaudeCliHost } from '../ClaudeCliHost'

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

const ENV_JSON = '{"env":{"CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN":"1","CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY":"1"}}'

describe('golden parity with adapters-claude 0.2.5', () => {
  const h = new ClaudeCliHost({ platform: 'linux' }) // POSIX golden; win32 path: win32.launch-files.test.ts

  it('buildCommand', () => {
    expect(h.buildCommand({})).toBe(`claude --settings '${ENV_JSON}'`)
    expect(h.buildCommand(FULL)).toBe(
      `claude --session-id sid-1 --system-prompt 'Hi sesh, don'\\''t' --permission-mode full --allowed-tools 'Bash(*)' --disallowed-tools 'Write(*)' --settings '${ENV_JSON}' --verbose`
    )
  })

  it('buildArgs', () => {
    expect(h.buildArgs({})).toEqual(['claude', '--settings', ENV_JSON])
    expect(h.buildArgs(FULL)).toEqual([
      'claude', '--session-id', 'sid-1', '--system-prompt', "Hi sesh, don't",
      '--permission-mode', 'full', '--allowed-tools', 'Bash(*)', '--disallowed-tools', 'Write(*)', '--settings', ENV_JSON, '--verbose'
    ])
  })

  it('display / session / features / install hint', () => {
    expect(h.getDisplayConfig()).toEqual({ icon: '✽', statusBarColor: 'blue', statusBarLabel: 'Claude Code' })
    expect(h.displayName).toBe('Claude Code')
    expect(h.command).toBe('claude')
    expect(h.defaultArgs).toEqual([])
    expect(h.getSessionIdArg()).toBe('--session-id')
    for (const f of ['session-id', 'system-prompt', 'model-selection', 'hooks', 'permissions'] as const) {
      expect(h.supportsFeature(f)).toBe(true)
    }
    expect(h.supportsFeature('mcp' as never)).toBe(false)
    expect(h.getInstallHint()).toBeUndefined()
  })

  it('generateSessionId returns a UUID', async () => {
    expect(await h.generateSessionId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  })
})
