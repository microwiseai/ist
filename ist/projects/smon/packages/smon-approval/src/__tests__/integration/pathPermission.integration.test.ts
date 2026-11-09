/**
 * Integration tests for path-based permission handling
 *
 * Tests the full flow from permission detection to approval decision
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { matchesAllowedTool, shouldAutoApprove } from '../../allowedTools.js'
import type { PermissionRequest } from '@ist/sbot'

// Mock the filesystem for profile reading
vi.mock('fs', async () => {
  const actual = await vi.importActual('fs')
  return {
    ...actual,
    readFileSync: vi.fn((path: string) => {
      if (path.includes('test-session.json')) {
        return JSON.stringify({ profile: 'test-profile' })
      }
      if (path.includes('test-profile.md')) {
        return `---
allowedTools:
  - Read
  - Edit
  - Path(~/**)
  - Path(/project/**)
  - Bash(git:*)
---
# Test Profile
`
      }
      throw new Error(`File not found: ${path}`)
    }),
    existsSync: vi.fn((path: string) => {
      return path.includes('test-session.json') || path.includes('test-profile.md')
    }),
  }
})

describe('Path Permission Integration', () => {
  describe('Claude Code permission prompts', () => {
    /**
     * Simulates Claude Code's path-based permission prompt scenarios
     */

    it('should handle "allow reading from <dir>/" prompt', () => {
      const request: PermissionRequest = {
        type: 'unknown',
        action: 'permission',
        fullMatch: 'Yes, allow reading from crimson/ from this project',
        isQuestion: true,
      }

      const result = matchesAllowedTool(request, ['Path(crimson/*)'])
      expect(result.matches).toBe(true)
    })

    it('should handle "allow reading from ~/<dir>" prompt', () => {
      const home = process.env.HOME || '/home/user'
      const request: PermissionRequest = {
        type: 'unknown',
        action: 'permission',
        target: undefined,
        fullMatch: `Yes, allow reading from ${home}/projects`,
        isQuestion: true,
      }

      const result = matchesAllowedTool(request, ['Path(~/*)'])
      expect(result.matches).toBe(true)
    })

    it('should handle nested project directory prompt', () => {
      const request: PermissionRequest = {
        type: 'unknown',
        action: 'permission',
        fullMatch: 'Allow access to /home/crimson/workspace/my-project',
        isQuestion: true,
      }

      const result = matchesAllowedTool(request, ['Path(/home/crimson/**)'])
      expect(result.matches).toBe(true)
    })
  })

  describe('Tool-specific path permissions', () => {
    it('should auto-approve Read for matching path', () => {
      const request: PermissionRequest = {
        type: 'read',
        action: 'read',
        target: '/project/src/components/Button.tsx',
        fullMatch: 'Read /project/src/components/Button.tsx',
        isQuestion: true,
      }

      const result = matchesAllowedTool(request, ['Read(/project/**)'])
      expect(result).toEqual({ matches: true, pattern: 'Read(/project/**)' })
    })

    it('should auto-approve Edit for matching path', () => {
      const request: PermissionRequest = {
        type: 'edit',
        action: 'edit',
        target: '/project/src/index.ts',
        fullMatch: 'Edit /project/src/index.ts',
        isQuestion: true,
      }

      const result = matchesAllowedTool(request, ['Edit(/project/**)'])
      expect(result).toEqual({ matches: true, pattern: 'Edit(/project/**)' })
    })

    it('should NOT auto-approve Edit when only Read is allowed', () => {
      const request: PermissionRequest = {
        type: 'edit',
        action: 'edit',
        target: '/project/src/index.ts',
        fullMatch: 'Edit /project/src/index.ts',
        isQuestion: true,
      }

      const result = matchesAllowedTool(request, ['Read(/project/**)'])
      expect(result.matches).toBe(false)
    })
  })

  describe('Complex path matching scenarios', () => {
    it('should match multiple allowed path patterns', () => {
      const request: PermissionRequest = {
        type: 'read',
        action: 'read',
        target: '/home/crimson/project/README.md',
        fullMatch: 'Read /home/crimson/project/README.md',
        isQuestion: true,
      }

      // Should match any of these patterns
      const patterns = [
        'Path(/home/crimson/**)',
        'Read(/home/crimson/**)',
        'Path(/home/**/project/*)',
      ]

      const result = matchesAllowedTool(request, patterns)
      expect(result.matches).toBe(true)
    })

    it('should reject paths outside allowed directories', () => {
      const request: PermissionRequest = {
        type: 'read',
        action: 'read',
        target: '/etc/passwd',
        fullMatch: 'Read /etc/passwd',
        isQuestion: true,
      }

      const result = matchesAllowedTool(request, [
        'Path(~/**)',
        'Path(/project/**)',
        'Read(/home/**)',
      ])
      expect(result.matches).toBe(false)
    })

    it('should handle paths with special characters', () => {
      const request: PermissionRequest = {
        type: 'read',
        action: 'read',
        target: '/project/src/my-component.test.ts',
        fullMatch: 'Read /project/src/my-component.test.ts',
        isQuestion: true,
      }

      const result = matchesAllowedTool(request, ['Path(/project/**)'])
      expect(result.matches).toBe(true)
    })

    it('should handle trailing slashes in paths', () => {
      const request: PermissionRequest = {
        type: 'read',
        action: 'read',
        target: '/project/src/',
        fullMatch: 'Read /project/src/',
        isQuestion: true,
      }

      const result = matchesAllowedTool(request, ['Path(/project/**)'])
      expect(result.matches).toBe(true)
    })
  })

  describe('Real-world permission scenarios', () => {
    const workspacePatterns = [
      'Read',
      'Edit',
      'Path(~/**)',
      'Path(/workspace/**)',
      'Bash(git:*)',
      'Bash(npm:*)',
    ]

    it('scenario: developer reading project files', () => {
      const request: PermissionRequest = {
        type: 'read',
        action: 'read',
        target: '/workspace/my-app/src/App.tsx',
        fullMatch: 'Read /workspace/my-app/src/App.tsx',
        isQuestion: true,
      }

      const result = matchesAllowedTool(request, workspacePatterns)
      expect(result.matches).toBe(true)
    })

    it('scenario: editing config file', () => {
      const request: PermissionRequest = {
        type: 'edit',
        action: 'edit',
        target: '/workspace/my-app/package.json',
        fullMatch: 'Edit /workspace/my-app/package.json',
        isQuestion: true,
      }

      const result = matchesAllowedTool(request, workspacePatterns)
      expect(result.matches).toBe(true)
    })

    it('scenario: git operations', () => {
      const request: PermissionRequest = {
        type: 'bash',
        action: 'execute',
        target: 'git commit -m "fix: update config"',
        fullMatch: 'Bash git commit -m "fix: update config"',
        isQuestion: true,
      }

      const result = matchesAllowedTool(request, workspacePatterns)
      expect(result.matches).toBe(true)
    })

    it('scenario: Claude Code asking for directory access', () => {
      const request: PermissionRequest = {
        type: 'unknown',
        action: 'permission',
        fullMatch: 'Yes, allow reading from workspace/ from this project',
        isQuestion: true,
      }

      const result = matchesAllowedTool(request, ['Path(workspace/**)'])
      expect(result.matches).toBe(true)
    })
  })
})
