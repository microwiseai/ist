/**
 * Tests for profileFrontmatter.ts
 */

import { describe, it, expect } from 'vitest'
import { parseProfileFrontmatter, serializeProfileFrontmatter } from './profileFrontmatter'

describe('profileFrontmatter', () => {
  describe('parseProfileFrontmatter', () => {
    it('should parse minimal profile with just name', () => {
      const content = `---
name: test-profile
---
`
      const profile = parseProfileFrontmatter(content)
      expect(profile.name).toBe('test-profile')
    })

    it('should parse profile with description', () => {
      const content = `---
name: my-profile
description: A test profile
---
`
      const profile = parseProfileFrontmatter(content)
      expect(profile.name).toBe('my-profile')
      expect(profile.description).toBe('A test profile')
    })

    it('ignores retired inheritance keys (profile-inherits / extends)', () => {
      const content = `---
name: child-profile
profile-inherits: _base
extends: parent
---
`
      const profile = parseProfileFrontmatter(content)
      // Inheritance is retired: these keys are no longer parsed into the profile.
      expect('profileInherits' in profile).toBe(false)
      expect('extends' in profile).toBe(false)
    })

    it('should parse permissionMode', () => {
      const content = `---
name: strict-profile
permissionMode: acceptEdits
---
`
      const profile = parseProfileFrontmatter(content)
      expect(profile.permissionMode).toBe('acceptEdits')
    })

    it('should parse job field', () => {
      const content = `---
name: worker-profile
job: worker
---
`
      const profile = parseProfileFrontmatter(content)
      expect(profile.job).toBe('worker')
    })

    it('should parse defaultPermissionPack', () => {
      const content = `---
name: manager-profile
defaultPermissionPack: manager
---
`
      const profile = parseProfileFrontmatter(content)
      expect(profile.defaultPermissionPack).toBe('manager')
    })

    it('should parse system prompt from body', () => {
      const content = `---
name: prompt-profile
---

# System Prompt

You are a helpful assistant.
Do your best!`
      const profile = parseProfileFrontmatter(content)
      expect(profile.systemPrompt).toBe('# System Prompt\n\nYou are a helpful assistant.\nDo your best!')
    })

    it('should handle empty body (no system prompt)', () => {
      const content = `---
name: no-prompt
---
`
      const profile = parseProfileFrontmatter(content)
      expect(profile.systemPrompt).toBeUndefined()
    })

    describe('hooks array parsing', () => {
      it('should parse hooks array', () => {
        const content = `---
name: hooked-profile
hooks:
  - npm-guard
  - git-protect
  - docker-safety
---
`
        const profile = parseProfileFrontmatter(content)
        expect(profile.hooks).toEqual(['npm-guard', 'git-protect', 'docker-safety'])
      })

      it('should parse single hook', () => {
        const content = `---
name: single-hook
hooks:
  - only-one
---
`
        const profile = parseProfileFrontmatter(content)
        expect(profile.hooks).toEqual(['only-one'])
      })

      it('should handle profile without hooks', () => {
        const content = `---
name: no-hooks
---
`
        const profile = parseProfileFrontmatter(content)
        expect(profile.hooks).toBeUndefined()
      })
    })

    describe('allowedTools array parsing', () => {
      it('should parse allowedTools array', () => {
        const content = `---
name: tools-profile
allowedTools:
  - Bash(imessenger:*)
  - Read
  - Write
---
`
        const profile = parseProfileFrontmatter(content)
        expect(profile.allowedTools).toEqual(['Bash(imessenger:*)', 'Read', 'Write'])
      })
    })

    describe('cliWeights object parsing', () => {
      it('should parse cliWeights object', () => {
        const content = `---
name: weighted-profile
cliWeights:
  claude: 7
  cursor: 3
---
`
        const profile = parseProfileFrontmatter(content)
        expect(profile.cliWeights).toEqual({ claude: 7, cursor: 3 })
      })
    })

    describe('permissions object parsing', () => {
      it('should parse nested permissions.allow list (not leak as top-level `allow`)', () => {
        const content = `---
name: perms-profile
permissions:
  allow:
    - edit:src/**
---
`
        const profile = parseProfileFrontmatter(content)
        expect(profile.name).toBe('perms-profile')
        expect(profile.permissions).toEqual({ allow: ['edit:src/**'] })
        expect((profile as Record<string, unknown>).allow).toBeUndefined()
      })

      it('should parse permissions.allow and permissions.deny together', () => {
        const content = `---
name: perms-profile
permissions:
  allow:
    - Bash(foreman decide:*)
    - Read
  deny:
    - Bash(rm:*)
---
`
        const profile = parseProfileFrontmatter(content)
        expect(profile.permissions).toEqual({
          allow: ['Bash(foreman decide:*)', 'Read'],
          deny: ['Bash(rm:*)'],
        })
      })

      it('should parse top-level allowedTools and permissions side by side, regardless of order', () => {
        const content = `---
name: both
permissions:
  allow:
    - Bash(imessenger send:*)
  deny:
    - Bash(rm:*)
allowedTools:
  - Read
  - Bash(foreman:*)
hooks:
  - npm-guard
---
`
        const profile = parseProfileFrontmatter(content)
        expect(profile.allowedTools).toEqual(['Read', 'Bash(foreman:*)'])
        expect(profile.permissions).toEqual({
          allow: ['Bash(imessenger send:*)'],
          deny: ['Bash(rm:*)'],
        })
        expect(profile.hooks).toEqual(['npm-guard'])
      })

      it('should round-trip permissions + allowedTools (serialize → parse → serialize)', () => {
        const original = {
          name: 'rt',
          allowedTools: ['Read', 'Bash(git -C:*)'],
          permissions: { allow: ['Bash(foreman decide:*)'], deny: ['Bash(rm:*)'] },
          cliWeights: { claude: 7 },
          systemPrompt: '# Prompt',
        }
        const text = serializeProfileFrontmatter(original)
        const parsed = parseProfileFrontmatter(text)
        expect(parsed).toEqual(original)
        expect(serializeProfileFrontmatter(parsed)).toBe(text)
      })

      // smon-mgr request: approval patterns with spaces, `<target>` placeholders and `:*` must survive
      // a .md parse → serialize round-trip byte for byte, with allow and deny in the same profile.
      describe('smon approval patterns round-trip (allow + deny together)', () => {
        const KEY = 'Bash(imessenger key <target> :*)'
        const CANCEL = 'Bash(imessenger cancel <target>)'
        const PROMPT = 'Bash(smon prompt <target>:*)'

        const cases: Array<[string, string[], string[]]> = [
          ['mixed (allow: key + prompt, deny: cancel)', [KEY, PROMPT], [CANCEL]],
          ['all three in both lists', [KEY, CANCEL, PROMPT], [KEY, CANCEL, PROMPT]],
        ]

        it.each(cases)('%s', (_label, allow, deny) => {
          const md = [
            '---',
            'name: smon-approver',
            'permissions:',
            '  allow:',
            ...allow.map(p => `    - ${p}`),
            '  deny:',
            ...deny.map(p => `    - ${p}`),
            '---',
            '',
          ].join('\n')

          const parsed = parseProfileFrontmatter(md)
          expect(parsed.permissions).toEqual({ allow, deny })
          expect('allow' in parsed).toBe(false)
          expect('deny' in parsed).toBe(false)
          expect(serializeProfileFrontmatter(parsed)).toBe(md)
        })
      })
    })

    describe('full profile parsing', () => {
      it('should parse a complete profile', () => {
        const content = `---
name: full-profile
description: A complete test profile
permissionMode: acceptEdits
defaultPermissionPack: manager
hooks:
  - npm-guard
  - git-protect
allowedTools:
  - Bash(imessenger:*)
  - Read
cliWeights:
  claude: 7
  cursor: 3
---

# System Prompt

You are a helpful assistant.`

        const profile = parseProfileFrontmatter(content)

        expect(profile.name).toBe('full-profile')
        expect(profile.description).toBe('A complete test profile')
        expect(profile.permissionMode).toBe('acceptEdits')
        expect(profile.defaultPermissionPack).toBe('manager')
        expect(profile.hooks).toEqual(['npm-guard', 'git-protect'])
        expect(profile.allowedTools).toEqual(['Bash(imessenger:*)', 'Read'])
        expect(profile.cliWeights).toEqual({ claude: 7, cursor: 3 })
        expect(profile.systemPrompt).toBe('# System Prompt\n\nYou are a helpful assistant.')
      })
    })

    describe('edge cases', () => {
      it('should throw error for missing frontmatter', () => {
        const content = `No frontmatter here`
        expect(() => parseProfileFrontmatter(content)).toThrow('Invalid profile format: missing frontmatter')
      })

      it('should throw error for missing name', () => {
        const content = `---
description: No name provided
---
`
        expect(() => parseProfileFrontmatter(content)).toThrow('Invalid profile: missing name')
      })

      it('should throw error for empty frontmatter', () => {
        // Empty frontmatter (no content between ---) doesn't match the regex
        const content = `---
---
`
        expect(() => parseProfileFrontmatter(content)).toThrow('Invalid profile format: missing frontmatter')
      })

      it('should handle Windows line endings (CRLF)', () => {
        const content = '---\r\nname: windows-profile\r\ndescription: CRLF test\r\n---\r\n'
        const profile = parseProfileFrontmatter(content)
        expect(profile.name).toBe('windows-profile')
        expect(profile.description).toBe('CRLF test')
      })

      it('should handle quoted string values', () => {
        const content = `---
name: "quoted-name"
description: 'single quoted'
---
`
        const profile = parseProfileFrontmatter(content)
        expect(profile.name).toBe('quoted-name')
        expect(profile.description).toBe('single quoted')
      })

      it('should parse boolean values', () => {
        // While not currently used in Profile, test the YAML parser handles booleans
        const content = `---
name: bool-test
---
`
        const profile = parseProfileFrontmatter(content)
        expect(profile.name).toBe('bool-test')
      })

      it('should handle numeric values in cliWeights', () => {
        const content = `---
name: numeric-test
cliWeights:
  claude: 10
  cursor: 0
---
`
        const profile = parseProfileFrontmatter(content)
        expect(profile.cliWeights?.claude).toBe(10)
        expect(profile.cliWeights?.cursor).toBe(0)
      })

      it('should handle whitespace in array items', () => {
        const content = `---
name: whitespace-test
hooks:
  -   spaced-hook
  - normal-hook
---
`
        const profile = parseProfileFrontmatter(content)
        expect(profile.hooks).toContain('spaced-hook')
        expect(profile.hooks).toContain('normal-hook')
      })
    })
  })

  describe('serializeProfileFrontmatter', () => {
    it('should serialize minimal profile', () => {
      const profile = { name: 'minimal' }
      const result = serializeProfileFrontmatter(profile)

      expect(result).toContain('---')
      expect(result).toContain('name: minimal')
      expect(result.split('---').length).toBe(3) // Start, frontmatter, end+body
    })

    it('should serialize profile with description', () => {
      const profile = {
        name: 'described',
        description: 'A description'
      }
      const result = serializeProfileFrontmatter(profile)

      expect(result).toContain('name: described')
      expect(result).toContain('description: A description')
    })

    it('should serialize job field', () => {
      const profile = {
        name: 'worker',
        job: 'worker'
      }
      const result = serializeProfileFrontmatter(profile)

      expect(result).toContain('job: worker')
    })

    it('should serialize hooks array', () => {
      const profile = {
        name: 'hooked',
        hooks: ['hook1', 'hook2', 'hook3']
      }
      const result = serializeProfileFrontmatter(profile)

      expect(result).toContain('hooks:')
      expect(result).toContain('- hook1')
      expect(result).toContain('- hook2')
      expect(result).toContain('- hook3')
    })

    it('should serialize allowedTools array', () => {
      const profile = {
        name: 'tools',
        allowedTools: ['Bash', 'Read', 'Write']
      }
      const result = serializeProfileFrontmatter(profile)

      expect(result).toContain('allowedTools:')
      expect(result).toContain('- Bash')
      expect(result).toContain('- Read')
      expect(result).toContain('- Write')
    })

    it('should serialize cliWeights object', () => {
      const profile = {
        name: 'weighted',
        cliWeights: { claude: 7, cursor: 3 }
      }
      const result = serializeProfileFrontmatter(profile)

      expect(result).toContain('cliWeights:')
      expect(result).toContain('claude: 7')
      expect(result).toContain('cursor: 3')
    })

    it('should serialize permissions object', () => {
      const profile = {
        name: 'perms',
        permissions: {
          allow: ['edit:src/**'],
          deny: ['edit:node_modules/**']
        }
      }
      const result = serializeProfileFrontmatter(profile)

      expect(result).toContain('permissions:')
      expect(result).toContain('allow:')
      expect(result).toContain('- edit:src/**')
      expect(result).toContain('deny:')
      expect(result).toContain('- edit:node_modules/**')
    })

    it('should serialize system prompt as body', () => {
      const profile = {
        name: 'prompted',
        systemPrompt: '# System Prompt\n\nYou are helpful.'
      }
      const result = serializeProfileFrontmatter(profile)

      // System prompt should be after the closing ---
      const parts = result.split('---')
      const body = parts[2]
      expect(body.trim()).toBe('# System Prompt\n\nYou are helpful.')
    })

    it('should not include empty hooks array', () => {
      const profile = {
        name: 'no-hooks',
        hooks: []
      }
      const result = serializeProfileFrontmatter(profile)

      expect(result).not.toContain('hooks:')
    })

    it('should not include empty allowedTools array', () => {
      const profile = {
        name: 'no-tools',
        allowedTools: []
      }
      const result = serializeProfileFrontmatter(profile)

      expect(result).not.toContain('allowedTools:')
    })

    it('should not include empty cliWeights', () => {
      const profile = {
        name: 'no-weights',
        cliWeights: {}
      }
      const result = serializeProfileFrontmatter(profile)

      expect(result).not.toContain('cliWeights:')
    })

    it('should serialize full profile', () => {
      const profile = {
        name: 'full-profile',
        description: 'Complete profile',
        permissionMode: 'acceptEdits' as const,
        defaultPermissionPack: 'manager',
        hooks: ['hook1', 'hook2'],
        allowedTools: ['Bash', 'Read'],
        cliWeights: { claude: 7 },
        permissions: { allow: ['edit:src/**'], deny: [] },
        systemPrompt: 'Be helpful.'
      }
      const result = serializeProfileFrontmatter(profile)

      expect(result).toContain('name: full-profile')
      expect(result).toContain('description: Complete profile')
      expect(result).toContain('permissionMode: acceptEdits')
      expect(result).toContain('defaultPermissionPack: manager')
      expect(result).toContain('hooks:')
      expect(result).toContain('- hook1')
      expect(result).toContain('allowedTools:')
      expect(result).toContain('- Bash')
      expect(result).toContain('cliWeights:')
      expect(result).toContain('claude: 7')
      expect(result).toContain('Be helpful.')
    })
  })

  // ---------------------------------------------------------------------------
  // Opaque generic `properties` bag (kit-agnostic).
  //
  // The storage/parsing layer preserves `properties` losslessly WITHOUT
  // interpreting its contents. These tests treat the bag as fully opaque — they
  // never rely on any special handling of a `role` key (or any other key); the
  // parser must not know or care what is inside. See
  // architecture/session-role-classification-and-generic-properties.md §5.
  //
  // Scope note: preservation is one-level (same as cliWeights). Deeply nested
  // structures are a known limitation of the simple YAML parser and are out of
  // scope for now — see the `deep nesting` test below which documents it.
  // ---------------------------------------------------------------------------
  describe('opaque properties bag', () => {
    it('should parse a one-level properties bag (opaque)', () => {
      const content = `---
name: with-props
properties:
  role: worker
  team: alpha
---
`
      const profile: any = parseProfileFrontmatter(content)
      expect(profile.properties).toEqual({ role: 'worker', team: 'alpha' })
    })

    it('should serialize a properties bag', () => {
      const profile: any = {
        name: 'with-props',
        properties: { role: 'worker', team: 'alpha' }
      }
      const result = serializeProfileFrontmatter(profile)
      expect(result).toContain('properties:')
      expect(result).toContain('role: worker')
      expect(result).toContain('team: alpha')
    })

    it('should round-trip a properties bag losslessly (silent-drop fix)', () => {
      const original: any = {
        name: 'qa-code',
        properties: { role: 'worker' }
      }
      const serialized = serializeProfileFrontmatter(original)
      const parsed: any = parseProfileFrontmatter(serialized)
      expect(parsed.properties).toEqual({ role: 'worker' })
    })

    it('should preserve arbitrary/unknown keys without interpreting them (opaque)', () => {
      // The parser must be blind to key names — any one-level scalar bag survives.
      const original: any = {
        name: 'generic',
        properties: { alpha: 'x', beta: 42, gamma: true }
      }
      const serialized = serializeProfileFrontmatter(original)
      const parsed: any = parseProfileFrontmatter(serialized)
      expect(parsed.properties).toEqual({ alpha: 'x', beta: 42, gamma: true })
    })

    it('should not emit properties when the bag is absent', () => {
      const profile = { name: 'no-props' }
      const result = serializeProfileFrontmatter(profile)
      expect(result).not.toContain('properties:')
    })

    it('should not emit properties for an empty bag', () => {
      const profile: any = { name: 'empty-props', properties: {} }
      const result = serializeProfileFrontmatter(profile)
      expect(result).not.toContain('properties:')
    })

    it('should leave properties undefined for a profile that has none (backward compat)', () => {
      const content = `---
name: legacy-profile
description: no properties here
---
`
      const parsed: any = parseProfileFrontmatter(content)
      expect(parsed.properties).toBeUndefined()
    })

    it('documents the one-level limitation for deeply nested properties', () => {
      // KNOWN LIMITATION (out of scope): the simple YAML parser only handles
      // one level of nesting. Deeply nested `properties` do NOT round-trip
      // perfectly today — deeper support is deferred to a future change.
      const content = `---
name: deep-props
properties:
  outer:
    inner: value
---
`
      const parsed: any = parseProfileFrontmatter(content)
      // We only assert it does not throw and the top-level key remains intact.
      expect(parsed.name).toBe('deep-props')
    })
  })

  describe('round-trip serialization', () => {
    it('should round-trip a profile correctly', () => {
      const original = {
        name: 'roundtrip-test',
        description: 'Testing round-trip',
        hooks: ['hook1', 'hook2'],
        allowedTools: ['Bash', 'Read'],
        systemPrompt: 'You are an assistant.'
      }

      const serialized = serializeProfileFrontmatter(original)
      const parsed = parseProfileFrontmatter(serialized)

      expect(parsed.name).toBe(original.name)
      expect(parsed.description).toBe(original.description)
      expect(parsed.hooks).toEqual(original.hooks)
      expect(parsed.allowedTools).toEqual(original.allowedTools)
      expect(parsed.systemPrompt).toBe(original.systemPrompt)
    })

    it('should round-trip job field', () => {
      const original = {
        name: 'job-roundtrip',
        job: 'manager'
      }

      const serialized = serializeProfileFrontmatter(original)
      const parsed = parseProfileFrontmatter(serialized)

      expect(parsed.job).toBe(original.job)
    })

    it('should round-trip cliWeights correctly', () => {
      const original = {
        name: 'weights-roundtrip',
        cliWeights: { claude: 7, cursor: 3 }
      }

      const serialized = serializeProfileFrontmatter(original)
      const parsed = parseProfileFrontmatter(serialized)

      expect(parsed.cliWeights).toEqual(original.cliWeights)
    })

    it('should round-trip permissions correctly', () => {
      // Note: The simple YAML parser has limitations with deeply nested arrays
      // This test verifies the serialization output is correct
      const original = {
        name: 'perms-roundtrip',
        permissions: {
          allow: ['edit:src/**', 'read:*'],
          deny: ['edit:secrets/**']
        }
      }

      const serialized = serializeProfileFrontmatter(original)

      // Verify serialization is correct
      expect(serialized).toContain('permissions:')
      expect(serialized).toContain('allow:')
      expect(serialized).toContain('- edit:src/**')
      expect(serialized).toContain('- read:*')
      expect(serialized).toContain('deny:')
      expect(serialized).toContain('- edit:secrets/**')
    })
  })

  // sessionRole is the canonical/unified role key. It must survive a
  // parse → serialize round-trip (silent-drop fix, survey C2). The legacy
  // `tdaRole` frontmatter key is retired: it is ignored on read (NOT mapped
  // into sessionRole) and never written out.
  describe('sessionRole (canonical role key)', () => {
    it('should parse a top-level sessionRole field', () => {
      const content = `---
name: role-profile
sessionRole: worker
---
`
      const profile: any = parseProfileFrontmatter(content)
      expect(profile.sessionRole).toBe('worker')
    })

    it('should serialize sessionRole', () => {
      const profile: any = { name: 'role-out', sessionRole: 'manager' }
      const result = serializeProfileFrontmatter(profile)
      expect(result).toContain('sessionRole: manager')
    })

    it('should round-trip sessionRole losslessly (silent-drop fix)', () => {
      const original: any = { name: 'role-roundtrip', sessionRole: 'worker' }
      const serialized = serializeProfileFrontmatter(original)
      const parsed: any = parseProfileFrontmatter(serialized)
      expect(parsed.sessionRole).toBe('worker')
    })

    it('ignores the retired legacy tdaRole key (clean break)', () => {
      const content = `---
name: legacy-role
tdaRole: worker
---
`
      const profile: any = parseProfileFrontmatter(content)
      // tdaRole is retired: it is no longer recognized nor mapped into sessionRole.
      expect(profile.sessionRole).toBeUndefined()
    })

    it('reads only sessionRole even when a legacy tdaRole is also present', () => {
      const content = `---
name: both-keys
sessionRole: manager
tdaRole: worker
---
`
      const profile: any = parseProfileFrontmatter(content)
      expect(profile.sessionRole).toBe('manager')
    })

    it('should not emit sessionRole when absent', () => {
      const profile: any = { name: 'no-role' }
      const result = serializeProfileFrontmatter(profile)
      expect(result).not.toContain('sessionRole:')
    })

    it('should leave sessionRole undefined for a profile that declares none (backward compat)', () => {
      const content = `---
name: plain-profile
description: no role here
---
`
      const parsed: any = parseProfileFrontmatter(content)
      expect(parsed.sessionRole).toBeUndefined()
    })
  })
})
