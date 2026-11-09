/**
 * CLI Tests
 *
 * Tests for CLI argument parsing, validation, and command handling.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Import adapters-core for adapter registry tests
import { AdapterRegistry } from '@ist/adapters-core'

// Import adapters to trigger registration
import '@ist/adapters-claude'
import '@ist/adapters-cursor'
import '@ist/adapters-codex'
import '@ist/adapters-gemini'

describe('CLI', () => {
  // Store original values
  const originalArgv = process.argv
  const originalExit = process.exit
  const originalConsoleLog = console.log
  const originalConsoleError = console.error

  let consoleOutput: string[] = []
  let consoleErrors: string[] = []
  let exitCode: number | undefined

  beforeEach(() => {
    consoleOutput = []
    consoleErrors = []
    exitCode = undefined

    // Mock console.log
    console.log = vi.fn((...args: unknown[]) => {
      consoleOutput.push(args.map(String).join(' '))
    })

    // Mock console.error
    console.error = vi.fn((...args: unknown[]) => {
      consoleErrors.push(args.map(String).join(' '))
    })

    // Mock process.exit
    process.exit = vi.fn((code?: number) => {
      exitCode = code
      throw new Error(`process.exit(${code})`)
    }) as never
  })

  afterEach(() => {
    process.argv = originalArgv
    process.exit = originalExit
    console.log = originalConsoleLog
    console.error = originalConsoleError
    vi.clearAllMocks()
  })

  describe('validateCliType', () => {
    // Adapters register with @ist/adapters-core

    it('should accept valid cli types', () => {
      const validTypes = ['claude', 'cursor', 'codex', 'gemini']
      const registeredTypes = AdapterRegistry.listTypes()

      // All valid types should be registered
      for (const type of validTypes) {
        expect(registeredTypes).toContain(type)
      }
    })

    it('should list all registered adapter types', () => {
      const types = AdapterRegistry.listTypes()
      expect(types).toEqual(expect.arrayContaining(['claude', 'cursor', 'codex', 'gemini']))
    })
  })

  describe('Argument Parsing', () => {
    describe('start command options', () => {
      it('should recognize --detach flag', async () => {
        // We test via the exported CLI interface
        const { cli } = await import('./index')

        // With --help, we can see that it parses correctly
        try {
          await cli.run(['start', '--help'])
        } catch {
          // process.exit throws
        }

        expect(consoleOutput.join('\n')).toContain('--detach')
        expect(consoleOutput.join('\n')).toContain('-d')
      })

      it('should recognize --cli flag in help', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['start', '--help'])
        } catch {
          // process.exit throws
        }

        expect(consoleOutput.join('\n')).toContain('--cli')
        expect(consoleOutput.join('\n')).toContain('claude')
        expect(consoleOutput.join('\n')).toContain('cursor')
        expect(consoleOutput.join('\n')).toContain('codex')
        expect(consoleOutput.join('\n')).toContain('gemini')
      })

      it('should recognize --claude-session-id flag in help', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['start', '--help'])
        } catch {
          // process.exit throws
        }

        expect(consoleOutput.join('\n')).toContain('--claude-session-id')
      })
    })

    describe('list command options', () => {
      it('should recognize --json flag in help', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['list', '--help'])
        } catch {
          // process.exit throws
        }

        expect(consoleOutput.join('\n')).toContain('--json')
        expect(consoleOutput.join('\n')).toContain('-j')
      })
    })

    describe('tail command options', () => {
      it('should recognize -n/--lines flag in help', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['tail', '--help'])
        } catch {
          // process.exit throws
        }

        expect(consoleOutput.join('\n')).toContain('--lines')
        expect(consoleOutput.join('\n')).toContain('-n')
      })

      it('should recognize -r/--run flag in help', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['tail', '--help'])
        } catch {
          // process.exit throws
        }

        expect(consoleOutput.join('\n')).toContain('--run')
        expect(consoleOutput.join('\n')).toContain('-r')
      })
    })

    describe('turn command', () => {
      it('should show help with --help', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['turn', '--help'])
        } catch {
          // process.exit throws
        }

        expect(consoleOutput.join('\n')).toContain('turn <session> <number>')
      })
    })

    describe('turns command', () => {
      it('should show help with --help', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['turns', '--help'])
        } catch {
          // process.exit throws
        }

        expect(consoleOutput.join('\n')).toContain('turns <session>')
        expect(consoleOutput.join('\n')).toContain('--last')
      })
    })
  })

  describe('Command Handling', () => {
    it('should show help with no arguments', async () => {
      const { cli } = await import('./index')

      try {
        await cli.run([])
      } catch {
        // process.exit throws
      }

      expect(consoleOutput.join('\n')).toContain('Loggable Session')
      expect(consoleOutput.join('\n')).toContain('Commands:')
    })

    it('should show help with --help', async () => {
      const { cli } = await import('./index')

      try {
        await cli.run(['--help'])
      } catch {
        // process.exit throws
      }

      expect(consoleOutput.join('\n')).toContain('Loggable Session')
      expect(consoleOutput.join('\n')).toContain('Commands:')
    })

    it('should show help with help command', async () => {
      const { cli } = await import('./index')

      try {
        await cli.run(['help'])
      } catch {
        // process.exit throws
      }

      expect(consoleOutput.join('\n')).toContain('Loggable Session')
    })

    it('should show version with --version', async () => {
      const { cli } = await import('./index')

      try {
        await cli.run(['--version'])
      } catch {
        // process.exit throws
      }

      // Version should match package.json format
      expect(consoleOutput.some(line => /^\d+\.\d+\.\d+/.test(line))).toBe(true)
    })

    it('should show version with -v', async () => {
      const { cli } = await import('./index')

      try {
        await cli.run(['-v'])
      } catch {
        // process.exit throws
      }

      expect(consoleOutput.some(line => /^\d+\.\d+\.\d+/.test(line))).toBe(true)
    })

    it('should show examples with examples command', async () => {
      const { cli } = await import('./index')

      try {
        await cli.run(['examples'])
      } catch {
        // process.exit throws
      }

      expect(consoleOutput.join('\n')).toContain('Usage Examples')
      expect(consoleOutput.join('\n')).toContain('Starting Sessions')
    })

    it('should error on unknown command', async () => {
      const { cli } = await import('./index')

      try {
        await cli.run(['unknowncommand'])
      } catch {
        // process.exit throws
      }

      expect(consoleErrors.join('\n')).toContain('Unknown command: unknowncommand')
      expect(exitCode).toBe(1)
    })

    describe('show command', () => {
      it('should error when session name is missing', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['show'])
        } catch {
          // process.exit throws
        }

        expect(consoleErrors.join('\n')).toContain('Missing session name')
        expect(exitCode).toBe(1)
      })
    })

    describe('attach command', () => {
      it('should error when session name is missing', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['attach'])
        } catch {
          // process.exit throws
        }

        expect(consoleErrors.join('\n')).toContain('Missing session name')
        expect(exitCode).toBe(1)
      })
    })

    describe('stop command', () => {
      it('should error when session name is missing', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['stop'])
        } catch {
          // process.exit throws
        }

        expect(consoleErrors.join('\n')).toContain('Missing session name')
        expect(exitCode).toBe(1)
      })
    })

    describe('delete command', () => {
      it('should error when session name is missing', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['delete'])
        } catch {
          // process.exit throws
        }

        expect(consoleErrors.join('\n')).toContain('Missing session name')
        expect(exitCode).toBe(1)
      })
    })

    describe('rename command', () => {
      it('should error when session names are missing', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['rename'])
        } catch {
          // process.exit throws
        }

        expect(consoleErrors.join('\n')).toContain('Missing session names')
        expect(exitCode).toBe(1)
      })

      it('should error when new name is missing', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['rename', 'old-name'])
        } catch {
          // process.exit throws
        }

        expect(consoleErrors.join('\n')).toContain('Missing session names')
        expect(exitCode).toBe(1)
      })
    })

    describe('config command', () => {
      it('should error on invalid config subcommand', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['config', 'invalid'])
        } catch {
          // process.exit throws
        }

        expect(consoleErrors.join('\n')).toContain('Unknown config subcommand: invalid')
        expect(exitCode).toBe(1)
      })

      it('should error on invalid config set command', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['config', 'set'])
        } catch {
          // process.exit throws
        }

        expect(consoleErrors.join('\n')).toContain('Invalid config set command')
        expect(exitCode).toBe(1)
      })

      it('should error on invalid interval value', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['config', 'set', 'interval', 'notanumber'])
        } catch {
          // process.exit throws
        }

        expect(consoleErrors.join('\n')).toContain('Invalid interval value')
        expect(exitCode).toBe(1)
      })
    })

    describe('turn command', () => {
      it('should error when session name or turn number is missing', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['turn'])
        } catch {
          // process.exit throws
        }

        expect(consoleErrors.join('\n')).toContain('Missing session name or turn number')
        expect(exitCode).toBe(1)
      })

      it('should error on invalid turn number', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['turn', 'session', '0'])
        } catch {
          // process.exit throws
        }

        expect(consoleErrors.join('\n')).toContain('Invalid turn number')
        expect(exitCode).toBe(1)
      })

      it('should error on non-numeric turn number', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['turn', 'session', 'abc'])
        } catch {
          // process.exit throws
        }

        expect(consoleErrors.join('\n')).toContain('Invalid turn number')
        expect(exitCode).toBe(1)
      })
    })

    describe('turns command', () => {
      it('should error when session name is missing', async () => {
        const { cli } = await import('./index')

        try {
          await cli.run(['turns'])
        } catch {
          // process.exit throws
        }

        expect(consoleErrors.join('\n')).toContain('Missing session name')
        expect(exitCode).toBe(1)
      })
    })
  })
})
