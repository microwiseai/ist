/**
 * Profile inheritance is fully RETIRED (P3 removed resolution; P4c removed
 * parsing of the `profile-inherits` / `extends` keys entirely).
 *
 * These tests lock the clean-break behaviour: the registry loads each profile as
 * a self-contained unit — inheritance keys are neither parsed nor resolved, no
 * inheritedPrompts are produced, no parent chain is walked, and a self/mutual
 * reference is harmless (never followed).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { FileSystemRegistry } from './FileSystemRegistry'
import { rmOwnTempDir } from '../test-support/test-cleanup'

describe('FileSystemRegistry — inheritance fully retired (P4c)', () => {
  let tempDir: string
  let registry: FileSystemRegistry

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ist-test-'))
    registry = new FileSystemRegistry({ basePath: tempDir, prefix: 'test-' })
    registry.initAppDir()
  })

  afterEach(() => {
    rmOwnTempDir(tempDir, 'ist-test-') // own mkdtemp dir only (path-checked)
  })

  /** Write a raw profile markdown file (bypasses the serializer). */
  function writeRawProfile(name: string, frontmatter: string, body = `Body of ${name}.`): void {
    const profilesDir = registry.getProfilesDir()
    if (!fs.existsSync(profilesDir)) fs.mkdirSync(profilesDir, { recursive: true })
    fs.writeFileSync(path.join(profilesDir, `${name}.md`), `---\n${frontmatter}\n---\n\n${body}\n`)
  }

  it('does not parse profile-inherits / extends and does not resolve a parent', () => {
    writeRawProfile('parent', 'name: parent', 'You are a parent assistant.')
    writeRawProfile('child', 'name: child\nprofile-inherits: parent\nextends: other', 'Child prompt.')

    const profile = registry.loadProfile('child')

    expect(profile).not.toBeNull()
    // Inheritance keys are not parsed onto the profile.
    expect('profileInherits' in profile!).toBe(false)
    expect('extends' in profile!).toBe(false)
    // Own systemPrompt only; no parent prompt pulled in, no inheritedPrompts.
    expect(profile!.systemPrompt).toBe('Child prompt.')
    expect('inheritedPrompts' in profile!).toBe(false)
  })

  it('does not inherit job from a declared parent', () => {
    writeRawProfile('parent', 'name: parent\njob: manager')
    writeRawProfile('child', 'name: child\nprofile-inherits: parent')

    const profile = registry.loadProfile('child')
    expect(profile).not.toBeNull()
    expect(profile!.job).toBeUndefined()
  })

  it('a self / mutual reference is harmless (never followed)', () => {
    writeRawProfile('self-ref', 'name: self-ref\nprofile-inherits: self-ref', 'Self.')
    expect(() => registry.loadProfile('self-ref')).not.toThrow()
    expect(registry.loadProfile('self-ref')!.systemPrompt).toBe('Self.')
  })

  it('loads a standalone profile normally', () => {
    writeRawProfile('standalone', 'name: standalone', 'Standalone prompt.')
    const profile = registry.loadProfile('standalone')
    expect(profile).not.toBeNull()
    expect(profile!.systemPrompt).toBe('Standalone prompt.')
    expect('inheritedPrompts' in profile!).toBe(false)
  })

  it('returns null for a non-existent profile', () => {
    expect(registry.loadProfile('does-not-exist')).toBeNull()
  })
})
