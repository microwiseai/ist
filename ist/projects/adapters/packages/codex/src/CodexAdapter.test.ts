import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import * as path from 'path'
import * as os from 'os'

// --- Stub the REAL fs module object (not vi.mock): the prompt-file writer now lives in
// @ist/cli-host-codex (external CJS), which vi.mock('fs') cannot reach. Spying on the
// shared fs object intercepts its calls too. Expectations below are unchanged. ---
vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined)
vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {})

// Import after mock setup
import { CodexAdapter } from './CodexAdapter'

// ── Helpers ──

function createAdapter(): CodexAdapter {
  return new CodexAdapter()
}

// ── Tests ──

describe('CodexAdapter', () => {
  let adapter: CodexAdapter

  beforeEach(() => {
    adapter = createAdapter()
    vi.clearAllMocks()
  })

  // ============================================================
  // Basic properties
  // ============================================================
  describe('properties', () => {
    it('should have correct type, displayName, command', () => {
      expect(adapter.type).toBe('codex')
      expect(adapter.displayName).toBe('OpenAI Codex')
      expect(adapter.command).toBe('codex')
    })

    it('should return undefined for getSessionIdArg', () => {
      expect(adapter.getSessionIdArg()).toBeUndefined()
    })

    it('should generate a valid UUID session id', async () => {
      const id = await adapter.generateSessionId()
      expect(id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
      )
    })
  })

  // ============================================================
  // buildCommand
  // ============================================================
  describe('buildCommand', () => {
    const expectedPromptDir = path.join(os.homedir(), '.ist', 'cache', 'codex-prompts')
    const istDir = path.join(os.homedir(), '.ist')

    it('should build basic command with approval-required flags (no options)', () => {
      const cmd = adapter.buildCommand({})
      // Default (no profile) → approval-required mode so smon can auto-approve.
      // ~/.ist is added as a writable dir so isesh start can write ~/.ist/sesh under
      // the workspace-write sandbox (which otherwise makes ~/.ist read-only), and
      // network_access is enabled so tmux unix-socket connect() is not blocked.
      expect(cmd).toBe(
        `codex --no-daemon -c tui.alternate_screen=never --ask-for-approval on-request --sandbox workspace-write --add-dir ${istDir} -c sandbox_workspace_write.network_access=true`
      )
    })

    it('should write system prompt file and add -c flag', () => {
      const cmd = adapter.buildCommand({
        profile: { systemPrompt: 'You are a helpful assistant.' },
        sessionName: 'test-session'
      })

      // fs calls
      expect(fs.mkdirSync).toHaveBeenCalledWith(expectedPromptDir, { recursive: true })
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        path.join(expectedPromptDir, 'test-session.md'),
        'You are a helpful assistant.',
        'utf-8'
      )

      // command contains -c model_instructions_file="..."
      expect(cmd).toContain('-c')
      expect(cmd).toContain('model_instructions_file=')
      expect(cmd).toContain('test-session.md')
    })

    it('should use randomUUID filename when sessionName is absent', () => {
      const cmd = adapter.buildCommand({
        profile: { systemPrompt: 'prompt' }
      })

      const writtenPath = (fs.writeFileSync as ReturnType<typeof vi.fn>).mock.calls[0][0] as string
      // Should end with .md and contain a UUID-ish filename
      expect(writtenPath).toMatch(/\.md$/)
      expect(cmd).toContain('model_instructions_file=')
    })

    it('should replace {{workspace}} placeholder with process.cwd()', () => {
      adapter.buildCommand({
        profile: { systemPrompt: 'Root is {{workspace}}' },
        sessionName: 'ws-test'
      })

      const writtenContent = (fs.writeFileSync as ReturnType<typeof vi.fn>).mock.calls[0][1] as string
      expect(writtenContent).toBe(`Root is ${process.cwd()}`)
      expect(writtenContent).not.toContain('{{workspace}}')
    })

    it('bypassPermissions → --ask-for-approval never (sandboxed; --full-auto removed in codex 0.162)', () => {
      const cmd = adapter.buildCommand({
        profile: { permissionMode: 'bypassPermissions' }
      })
      expect(cmd).not.toContain('--full-auto')
      expect(cmd).toContain('--ask-for-approval never --sandbox workspace-write')
      expect(cmd).not.toContain('on-request')
    })

    it('should NOT add --full-auto for other permission modes (uses approval mode)', () => {
      const cmd = adapter.buildCommand({
        profile: { permissionMode: 'default' }
      })
      expect(cmd).not.toContain('--full-auto')
      // Non-bypass modes → approval-required flags instead.
      expect(cmd).toContain('--ask-for-approval on-request')
      expect(cmd).toContain('--sandbox workspace-write')
    })

    it('should add ~/.ist as a writable dir (--add-dir) in non-bypass mode so isesh start can write ~/.ist/sesh', () => {
      const cmd = adapter.buildCommand({
        profile: { permissionMode: 'default' }
      })
      expect(cmd).toContain(`--sandbox workspace-write --add-dir ${istDir}`)
    })

    it('should enable network_access via -c in non-bypass mode (tmux unix-socket connect() under workspace-write)', () => {
      const cmd = adapter.buildCommand({
        profile: { permissionMode: 'default' }
      })
      expect(cmd).toContain(`--add-dir ${istDir} -c sandbox_workspace_write.network_access=true`)
    })

    it('bypassPermissions also gets --add-dir ~/.ist + network_access (same workspace-write sandbox)', () => {
      const cmd = adapter.buildCommand({
        profile: { permissionMode: 'bypassPermissions' }
      })
      expect(cmd).toContain(`--sandbox workspace-write --add-dir ${istDir} -c sandbox_workspace_write.network_access=true`)
    })

    it('should append extraArgs after approval flags', () => {
      const cmd = adapter.buildCommand({
        extraArgs: ['--model', 'o3']
      })
      expect(cmd).toBe(
        `codex --no-daemon -c tui.alternate_screen=never --ask-for-approval on-request --sandbox workspace-write --add-dir ${istDir} -c sandbox_workspace_write.network_access=true --model o3`
      )
    })

    it('should combine systemPrompt, permissionMode, and extraArgs', () => {
      const cmd = adapter.buildCommand({
        profile: {
          systemPrompt: 'Be concise.',
          permissionMode: 'bypassPermissions'
        },
        extraArgs: ['--model', 'o3'],
        sessionName: 'combo'
      })

      expect(cmd).toContain('model_instructions_file=')
      expect(cmd).toContain('--ask-for-approval never')
      expect(cmd).not.toContain('--full-auto')
      expect(cmd).toContain('--model o3')
    })

    it('should throw with cause when file write fails', () => {
      const originalError = new Error('EACCES')
      vi.mocked(fs.writeFileSync).mockImplementation(() => { throw originalError })

      expect(() =>
        adapter.buildCommand({
          profile: { systemPrompt: 'fail' },
          sessionName: 'err-test'
        })
      ).toThrowError(/Failed to write codex prompt file/)

      try {
        adapter.buildCommand({
          profile: { systemPrompt: 'fail' },
          sessionName: 'err-test'
        })
      } catch (e: any) {
        expect(e.cause).toBe(originalError)
      }
    })

    it('should throw with cause when mkdirSync fails', () => {
      const originalError = new Error('EPERM')
      vi.mocked(fs.mkdirSync).mockImplementation(() => { throw originalError })

      expect(() =>
        adapter.buildCommand({
          profile: { systemPrompt: 'fail' },
          sessionName: 'mkdir-err'
        })
      ).toThrowError(/Failed to write codex prompt file/)

      try {
        adapter.buildCommand({
          profile: { systemPrompt: 'fail' },
          sessionName: 'mkdir-err'
        })
      } catch (e: any) {
        expect(e.cause).toBe(originalError)
      }
    })
  })

  // ============================================================
  // Startup prompt handlers
  // ============================================================
  describe('getStartupPromptHandlers', () => {
    it('should return handlers for daemon, update and trust prompts', () => {
      const handlers = adapter.getStartupPromptHandlers()
      expect(handlers).toHaveLength(4)
    })

    it('daemon handler matches the real codex 0.162 dialog and answers "1" (never Enter → "3. Cancel")', () => {
      const h = adapter.getStartupPromptHandlers().find(x => x.description?.includes('background server'))!
      expect(h).toBeDefined()
      // text only — NO Enter (digit confirms; next screen is the update prompt on "Update now")
      expect(h.response).toEqual({ text: '1' })
      // captured verbatim from win-codex-poc (codex 0.162 CLI vs 0.166 daemon)
      const sample = [
        '  Background server has incompatible feature settings',
        '  This session requires mcp_oauth_refresh_coordination to be disabled',
        '  Restart will use these shared feature settings:',
        '    mcp_oauth_refresh_coordination = false',
        '  These settings persist and can disable functionality for other clients.',
        '  Restart may interrupt active or queued work.',
        '',
        '  1. Run without daemon this time',
        '  2. Restart with these settings',
        '› 3. Cancel'
      ].join('\n')
      expect(h.pattern.test(sample)).toBe(true)
      // only the daemon handler fires on it
      const fired = adapter.getStartupPromptHandlers().filter(x => x.pattern.test(sample))
      expect(fired).toEqual([h])
    })

    it('update handler should match update prompt and respond with "2"', () => {
      const handlers = adapter.getStartupPromptHandlers()
      const updateHandler = handlers.find(h => h.description?.includes('update'))!
      expect(updateHandler).toBeDefined()
      expect(updateHandler.response).toBe('2')

      const sample = 'Update available v1.2.3\n1. Update now\n2. Skip'
      expect(updateHandler.pattern.test(sample)).toBe(true)
    })

    it('trust handler should match trust prompt and respond with "1"', () => {
      const handlers = adapter.getStartupPromptHandlers()
      const trustHandler = handlers.find(h => h.description?.includes('Trust'))!
      expect(trustHandler).toBeDefined()
      expect(trustHandler.response).toBe('1')

      const sample = 'Do you trust the contents of /some/dir?\n1. Yes\n2. No'
      expect(trustHandler.pattern.test(sample)).toBe(true)
    })

    it('codex 0.166 trust wording ("Trust this folder?") is answered with "1"', () => {
      const sample = [
        '  Trust this folder? Codex can read, edit, and run files here, subject to your permission',
        '  settings. Folder settings can run code automatically, even without a model request. Continue',
        '  only if you trust these files. Your trust decision will be saved.',
        '› 1. Trust and continue',
        '  2. Quit',
        '  enter continue · esc quit'
      ].join('\n')
      const fired = adapter.getStartupPromptHandlers().filter(h => h.pattern.test(sample))
      expect(fired).toHaveLength(1)
      expect(fired[0].response).toBe('1')
    })

    it('update/trust keep legacy string responses (digit+Enter measured safe; string-only consumers)', () => {
      const hs = adapter.getStartupPromptHandlers()
      for (const h of hs.filter(x => x !== hs.find(y => y.description?.includes('background server')))) {
        expect(typeof h.response).toBe('string')
      }
    })

    it('handlers should NOT match unrelated content', () => {
      const handlers = adapter.getStartupPromptHandlers()
      for (const h of handlers) {
        expect(h.pattern.test('Hello world')).toBe(false)
        expect(h.pattern.test('codex ready')).toBe(false)
      }
    })
  })
})

// ============================================================
// CodexPatterns (accessed via statusPatternProvider)
// ============================================================
describe('CodexPatterns', () => {
  // Access patterns through adapter since CodexPatterns is not exported
  const adapter = new CodexAdapter()
  const patterns = (adapter as any).statusPatternProvider

  describe('waiting input detection', () => {
    const waitingInputSamples = [
      'press enter to confirm or esc to cancel',
      'Confirm with Y Enter',
      'Allow command?',
      'Proceed? [y/n]',
      'yes (y)',
    ]

    it.each(waitingInputSamples)(
      'hasPermissionPrompt should detect: "%s"',
      (sample) => {
        expect(patterns.hasPermissionPrompt(sample)).toBe(true)
      }
    )

    it('hasPermissionPrompt should return false for normal content', () => {
      expect(patterns.hasPermissionPrompt('Hello world')).toBe(false)
      expect(patterns.hasPermissionPrompt('Processing files...')).toBe(false)
    })
  })

  describe('busy detection', () => {
    it('isThinking should detect "esc to interrupt"', () => {
      expect(patterns.isThinking('Working... esc to interrupt')).toBe(true)
    })

    it('isThinking should return false when permission prompt is present', () => {
      expect(
        patterns.isThinking('press enter to confirm or esc to cancel')
      ).toBe(false)
    })

    it('isThinking should return false for idle content', () => {
      expect(patterns.isThinking('codex ready')).toBe(false)
    })
  })

  describe('tool running detection', () => {
    it('isToolRunning should detect tool tree + interrupt', () => {
      const content = '  └ readFile\nesc to interrupt'
      expect(patterns.isToolRunning(content)).toBe(true)
    })

    it('isToolRunning should return false without tool tree', () => {
      expect(patterns.isToolRunning('esc to interrupt')).toBe(false)
    })
  })

  describe('stopped detection', () => {
    it('isStopped should detect error in last 5 lines', () => {
      const content = 'line1\nline2\nline3\nError: something failed\nlast'
      expect(patterns.isStopped(content)).toBe(true)
    })

    it('isStopped should detect Interrupted', () => {
      const content = 'line1\nInterrupted\nline3'
      expect(patterns.isStopped(content)).toBe(true)
    })

    it('isStopped should return false for normal output', () => {
      expect(patterns.isStopped('Everything is fine\ndone')).toBe(false)
    })
  })

  describe('getPatterns', () => {
    it('should return array of StatusPattern objects', () => {
      const result = patterns.getPatterns()
      expect(result.length).toBeGreaterThan(0)
      for (const p of result) {
        expect(p).toHaveProperty('name')
        expect(p).toHaveProperty('pattern')
        expect(p).toHaveProperty('description')
        expect(p.pattern).toBeInstanceOf(RegExp)
      }
    })
  })

  describe('indicator line detection', () => {
    it('getLastActiveIndicatorLine should find interrupt line', () => {
      const content = 'line0\nesc to interrupt\nline2'
      expect(patterns.getLastActiveIndicatorLine(content)).toBe(1)
    })

    it('getLastActiveIndicatorLine should return -1 when no indicator', () => {
      expect(patterns.getLastActiveIndicatorLine('no indicators here')).toBe(-1)
    })

    it('getLastPermissionLine should find permission prompt line', () => {
      const content = 'line0\nProceed? [y/n]\nline2'
      expect(patterns.getLastPermissionLine(content)).toBe(1)
    })

    it('getLastPermissionLine should return -1 when no prompt', () => {
      expect(patterns.getLastPermissionLine('nothing here')).toBe(-1)
    })
  })

  describe('edge cases', () => {
    it('hasActiveIndicator combines thinking and tool detection', () => {
      expect(patterns.hasActiveIndicator('esc to interrupt')).toBe(true)
      expect(patterns.hasActiveIndicator('idle content')).toBe(false)
    })

    it('isHookRunning always returns false', () => {
      expect(patterns.isHookRunning('anything')).toBe(false)
    })

    it('detectDetail returns "thinking"', () => {
      expect(patterns.detectDetail('any content')).toBe('thinking')
    })

    it('hasQuestionPrompt detects multiline confirm pattern', () => {
      const sample = 'Do you want to proceed?\nSome details\nyes'
      expect(patterns.hasQuestionPrompt(sample)).toBe(true)
      expect(patterns.hasQuestionPrompt('simple text')).toBe(false)
    })
  })
})
