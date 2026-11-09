import { describe, it, expect } from 'vitest'
import { matchesAllowedTool } from '../allowedTools.js'
import type { PermissionRequest } from '@ist/sbot'

describe('matchesAllowedTool', () => {
  describe('simple tool patterns', () => {
    it('should match Read tool', () => {
      const request: PermissionRequest = {
        type: 'read',
        action: 'read',
        target: '/path/to/file.ts',
        fullMatch: 'Read /path/to/file.ts',
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Read'])).toEqual({ matches: true, pattern: 'Read' })
      expect(matchesAllowedTool(request, ['read'])).toEqual({ matches: true, pattern: 'read' })
    })

    it('should match Edit tool', () => {
      const request: PermissionRequest = {
        type: 'edit',
        action: 'edit',
        target: '/path/to/file.ts',
        fullMatch: 'Edit /path/to/file.ts',
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Edit'])).toEqual({ matches: true, pattern: 'Edit' })
    })

    it('should match Write tool', () => {
      const request: PermissionRequest = {
        type: 'write',
        action: 'write',
        target: '/path/to/file.ts',
        fullMatch: 'Write /path/to/file.ts',
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Write'])).toEqual({ matches: true, pattern: 'Write' })
    })

    it('should not match when tool not in allowed list', () => {
      const request: PermissionRequest = {
        type: 'edit',
        action: 'edit',
        target: '/path/to/file.ts',
        fullMatch: 'Edit /path/to/file.ts',
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Read'])).toEqual({ matches: false })
    })
  })

  describe('Bash patterns', () => {
    it('should match any Bash command with "Bash" pattern', () => {
      const request: PermissionRequest = {
        type: 'bash',
        action: 'execute',
        target: 'npm install',
        fullMatch: 'Bash npm install',
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Bash'])).toEqual({ matches: true, pattern: 'Bash' })
      expect(matchesAllowedTool(request, ['bash'])).toEqual({ matches: true, pattern: 'bash' })
    })

    it('should match Bash(git:*) pattern for git commands', () => {
      const request: PermissionRequest = {
        type: 'bash',
        action: 'execute',
        target: 'git status',
        fullMatch: 'Bash git status',
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Bash(git:*)'])).toEqual({ matches: true, pattern: 'Bash(git:*)' })
    })

    it('should match Bash(npm:*) pattern for npm commands', () => {
      const request: PermissionRequest = {
        type: 'bash',
        action: 'execute',
        target: 'npm run build',
        fullMatch: 'Bash npm run build',
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Bash(npm:*)'])).toEqual({ matches: true, pattern: 'Bash(npm:*)' })
    })

    it('should not match Bash(git:*) for non-git commands', () => {
      const request: PermissionRequest = {
        type: 'bash',
        action: 'execute',
        target: 'npm install',
        fullMatch: 'Bash npm install',
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Bash(git:*)'])).toEqual({ matches: false })
    })

    it('should match exact command pattern', () => {
      const request: PermissionRequest = {
        type: 'bash',
        action: 'execute',
        target: 'npm run test',
        fullMatch: 'Bash npm run test',
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Bash(npm run:*)'])).toEqual({ matches: true, pattern: 'Bash(npm run:*)' })
    })
  })

  describe('multiple patterns', () => {
    it('should match if any pattern matches', () => {
      const request: PermissionRequest = {
        type: 'bash',
        action: 'execute',
        target: 'git push',
        fullMatch: 'Bash git push',
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Read', 'Edit', 'Bash(git:*)'])).toEqual({ matches: true, pattern: 'Bash(git:*)' })
    })

    it('should return first matching pattern', () => {
      const request: PermissionRequest = {
        type: 'read',
        action: 'read',
        target: '/file.ts',
        fullMatch: 'Read /file.ts',
        isQuestion: false,
      }

      const result = matchesAllowedTool(request, ['Read', 'read'])
      expect(result.matches).toBe(true)
      expect(result.pattern).toBe('Read')
    })
  })

  describe('Path patterns', () => {
    it('should match Path(~/*) for home directory paths', () => {
      const home = process.env.HOME || '/home/user'
      const request: PermissionRequest = {
        type: 'read',
        action: 'read',
        target: `${home}/Documents/file.ts`,
        fullMatch: `Read ${home}/Documents/file.ts`,
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Path(~/*)']).matches).toBe(true)
    })

    it('should match Path(/project/*) for specific project paths', () => {
      const request: PermissionRequest = {
        type: 'read',
        action: 'read',
        target: '/project/src/index.ts',
        fullMatch: 'Read /project/src/index.ts',
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Path(/project/*)'])).toEqual({
        matches: true,
        pattern: 'Path(/project/*)',
      })
    })

    it('should match path-based permission message', () => {
      const request: PermissionRequest = {
        type: 'unknown',
        action: 'permission',
        fullMatch: 'Yes, allow reading from crimson/ from this project',
        isQuestion: true,
      }

      expect(matchesAllowedTool(request, ['Path(crimson/*)']).matches).toBe(true)
    })

    it('should match "allow access to" pattern', () => {
      const request: PermissionRequest = {
        type: 'unknown',
        action: 'permission',
        fullMatch: 'Allow access to /home/user/workspace',
        isQuestion: true,
      }

      expect(matchesAllowedTool(request, ['Path(/home/user/*)']).matches).toBe(true)
    })

    it('should not match Path pattern for different directory', () => {
      const request: PermissionRequest = {
        type: 'read',
        action: 'read',
        target: '/other/path/file.ts',
        fullMatch: 'Read /other/path/file.ts',
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Path(/project/*)']).matches).toBe(false)
    })

    it('should match deeply nested paths with ** pattern', () => {
      const request: PermissionRequest = {
        type: 'read',
        action: 'read',
        target: '/project/deep/nested/path/file.ts',
        fullMatch: 'Read /project/deep/nested/path/file.ts',
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Path(/project/**)'])).toEqual({
        matches: true,
        pattern: 'Path(/project/**)',
      })
    })
  })

  describe('Tool with path patterns', () => {
    it('should match Read(/path/*) for read requests with matching path', () => {
      const request: PermissionRequest = {
        type: 'read',
        action: 'read',
        target: '/home/crimson/project/file.ts',
        fullMatch: 'Read /home/crimson/project/file.ts',
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Read(/home/crimson/*)'])).toEqual({
        matches: true,
        pattern: 'Read(/home/crimson/*)',
      })
    })

    it('should match Edit(/path/*) for edit requests with matching path', () => {
      const request: PermissionRequest = {
        type: 'edit',
        action: 'edit',
        target: '/workspace/src/index.ts',
        fullMatch: 'Edit /workspace/src/index.ts',
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Edit(/workspace/*)'])).toEqual({
        matches: true,
        pattern: 'Edit(/workspace/*)',
      })
    })

    it('should not match Edit pattern for Read request', () => {
      const request: PermissionRequest = {
        type: 'read',
        action: 'read',
        target: '/workspace/src/index.ts',
        fullMatch: 'Read /workspace/src/index.ts',
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Edit(/workspace/*)']).matches).toBe(false)
    })

    it('should match Write(/path/*) for write requests', () => {
      const request: PermissionRequest = {
        type: 'write',
        action: 'write',
        target: '/tmp/output.txt',
        fullMatch: 'Write /tmp/output.txt',
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Write(/tmp/*)'])).toEqual({
        matches: true,
        pattern: 'Write(/tmp/*)',
      })
    })

    it('should support ~ expansion in tool path patterns', () => {
      const home = process.env.HOME || '/home/user'
      const request: PermissionRequest = {
        type: 'read',
        action: 'read',
        target: `${home}/Documents/file.ts`,
        fullMatch: `Read ${home}/Documents/file.ts`,
        isQuestion: false,
      }

      expect(matchesAllowedTool(request, ['Read(~/Documents/*)']).matches).toBe(true)
    })
  })
})
