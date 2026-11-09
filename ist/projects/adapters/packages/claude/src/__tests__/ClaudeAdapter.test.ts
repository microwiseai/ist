import { describe, it, expect, beforeEach } from 'vitest'
import { AdapterRegistry } from '@ist/adapters-core'
import { ClaudeAdapter } from '../ClaudeAdapter'

describe('ClaudeAdapter', () => {
  let adapter: ClaudeAdapter

  beforeEach(() => {
    adapter = new ClaudeAdapter()
  })

  describe('type', () => {
    it('returns "claude"', () => {
      expect(adapter.type).toBe('claude')
    })
  })

  describe('getDisplayConfig()', () => {
    it('returns valid DisplayConfig', () => {
      const config = adapter.getDisplayConfig()

      expect(config).toBeDefined()
      expect(config.icon).toBe('✽')
      expect(config.statusBarColor).toBe('blue')
      expect(config.statusBarLabel).toBe('Claude Code')
    })

    it('has required DisplayConfig properties', () => {
      const config = adapter.getDisplayConfig()

      expect(typeof config.icon).toBe('string')
      expect(typeof config.statusBarColor).toBe('string')
      expect(typeof config.statusBarLabel).toBe('string')
    })
  })

  describe('buildCommand()', () => {
    it('returns basic command string', () => {
      const command = adapter.buildCommand({})

      expect(command).toContain('claude')
      expect(typeof command).toBe('string')
    })

    it('includes session ID when provided', () => {
      const command = adapter.buildCommand({ sessionId: 'test-session' })

      expect(command).toContain('--session-id')
      expect(command).toContain('test-session')
    })

    it('includes system prompt when profile has it', () => {
      const command = adapter.buildCommand({
        profile: {
          name: 'test',
          systemPrompt: 'You are a helpful assistant'
        }
      })

      expect(command).toContain('--system-prompt')
      expect(command).toContain('You are a helpful assistant')
    })

    it('includes permission mode when profile has it', () => {
      const command = adapter.buildCommand({
        profile: {
          name: 'test',
          permissionMode: 'full'
        }
      })

      expect(command).toContain('--permission-mode')
      expect(command).toContain('full')
    })

    it('includes allowed tools patterns', () => {
      const command = adapter.buildCommand({
        profile: {
          name: 'test',
          permissions: {
            allow: ['Bash(*)', 'Read(*)']
          }
        }
      })

      expect(command).toContain('--allowed-tools')
      expect(command).toContain('Bash(*)')
      expect(command).toContain('Read(*)')
    })

    it('includes disallowed tools patterns', () => {
      const command = adapter.buildCommand({
        profile: {
          name: 'test',
          permissions: {
            deny: ['Write(*)']
          }
        }
      })

      expect(command).toContain('--disallowed-tools')
      expect(command).toContain('Write(*)')
    })

    it('includes extra args', () => {
      const command = adapter.buildCommand({
        extraArgs: ['--verbose', '--debug']
      })

      expect(command).toContain('--verbose')
      expect(command).toContain('--debug')
    })
  })

  describe('buildArgs()', () => {
    // Regression: ClaudeAdapter must override buildArgs so the T-b2 tmux launch
    // path (loggable-core session-launch) emits --system-prompt. The BaseAdapter
    // default drops it, silently losing profile system prompts. Same class of bug
    // as the copilot --session-id buildArgs regression.
    it('returns a clean argv array starting with the command', () => {
      const argv = adapter.buildArgs({})

      expect(Array.isArray(argv)).toBe(true)
      expect(argv[0]).toBe('claude')
    })

    it('includes session ID when provided', () => {
      const argv = adapter.buildArgs({ sessionId: 'test-session' })

      expect(argv).toContain('--session-id')
      expect(argv).toContain('test-session')
      // adjacency: flag immediately precedes its value
      expect(argv[argv.indexOf('--session-id') + 1]).toBe('test-session')
    })

    it('includes system prompt when profile has it', () => {
      const argv = adapter.buildArgs({
        profile: {
          name: 'test',
          systemPrompt: 'You are a helpful assistant'
        }
      })

      expect(argv).toContain('--system-prompt')
      // RAW value — no surrounding single-quotes (shell-escape layer quotes it)
      expect(argv).toContain('You are a helpful assistant')
      expect(argv[argv.indexOf('--system-prompt') + 1]).toBe('You are a helpful assistant')
    })

    it('substitutes {{SESSION_NAME}} placeholder in the system prompt', () => {
      const argv = adapter.buildArgs({
        sessionName: 'my-sesh',
        profile: {
          name: 'test',
          systemPrompt: 'Session: {{SESSION_NAME}}'
        }
      })

      expect(argv).toContain('Session: my-sesh')
    })

    it('does not wrap the system prompt value in single quotes', () => {
      const argv = adapter.buildArgs({
        profile: {
          name: 'test',
          systemPrompt: "don't stop"
        }
      })

      const value = argv[argv.indexOf('--system-prompt') + 1]
      expect(value).toBe("don't stop")
      expect(value.startsWith("'")).toBe(false)
    })

    it('includes permission mode when profile has it', () => {
      const argv = adapter.buildArgs({
        profile: {
          name: 'test',
          permissionMode: 'full'
        }
      })

      expect(argv).toContain('--permission-mode')
      expect(argv).toContain('full')
    })

    it('includes allowed tools patterns (raw, unquoted)', () => {
      const argv = adapter.buildArgs({
        profile: {
          name: 'test',
          permissions: {
            allow: ['Bash(*)', 'Read(*)']
          }
        }
      })

      expect(argv).toContain('--allowed-tools')
      expect(argv).toContain('Bash(*)')
      expect(argv).toContain('Read(*)')
    })

    it('includes disallowed tools patterns (raw, unquoted)', () => {
      const argv = adapter.buildArgs({
        profile: {
          name: 'test',
          permissions: {
            deny: ['Write(*)']
          }
        }
      })

      expect(argv).toContain('--disallowed-tools')
      expect(argv).toContain('Write(*)')
    })

    it('includes extra args', () => {
      const argv = adapter.buildArgs({
        extraArgs: ['--verbose', '--debug']
      })

      expect(argv).toContain('--verbose')
      expect(argv).toContain('--debug')
    })

    it('is semantically consistent with buildCommand for a full profile', () => {
      const options = {
        sessionId: 'sid-1',
        sessionName: 'sesh-x',
        profile: {
          name: 'test',
          systemPrompt: 'Be helpful',
          permissionMode: 'full',
          permissions: { allow: ['Bash(*)'], deny: ['Write(*)'] }
        }
      }

      const argv = adapter.buildArgs(options)
      const cmd = adapter.buildCommand(options)

      for (const flag of [
        '--session-id',
        '--system-prompt',
        '--permission-mode',
        '--allowed-tools',
        '--disallowed-tools'
      ]) {
        expect(argv).toContain(flag)
        expect(cmd).toContain(flag)
      }
    })
  })
})

describe('Auto-registration', () => {
  it('registers adapter when module is imported', async () => {
    // Clear registry first
    AdapterRegistry.clear()

    // Import the module (triggers auto-registration)
    await import('../index')

    // Verify adapter is registered
    const adapter = AdapterRegistry.tryGet('claude')
    expect(adapter).toBeDefined()
    expect(adapter?.type).toBe('claude')
  })
})
