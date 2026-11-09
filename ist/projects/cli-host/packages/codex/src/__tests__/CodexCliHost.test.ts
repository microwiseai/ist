import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

// --- Mock fs before importing adapter ---
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof fs>('fs')
  return {
    ...actual,
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn()
  }
})

// Import after mock setup
import { CodexCliHost } from '../CodexCliHost'

// ── Helpers ──

function createAdapter(): CodexCliHost {
  return new CodexCliHost()
}

// ── Tests ──

describe('CodexCliHost (moved from CodexAdapter tests, expectations unchanged)', () => {
  let adapter: CodexCliHost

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
})
