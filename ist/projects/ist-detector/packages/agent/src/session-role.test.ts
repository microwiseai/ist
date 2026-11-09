import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  createProfileRoleClassifier,
  sessionRoleFieldClassifier,
  builtinClassifiers,
  PROFILE_ROLE_PRIORITY,
  SESSION_ROLE_FIELD_PRIORITY,
  type RegisteredClassifier,
} from '@ist/session-classifier'
import { resolveSessionRole, _clearRoleCache } from './session-role.js'

/**
 * Stamping proof: the detector-agent resolves the session role from the leaf
 * profile's own `sessionRole` frontmatter before sending the register payload.
 * The (fs-based) profile classifier is pointed at a temp profiles dir so the test
 * is hermetic (no dependency on ~/.ist).
 */
describe('resolveSessionRole (agent-side stamping)', () => {
  let profilesDir: string
  let classifiers: RegisteredClassifier[]

  beforeEach(() => {
    _clearRoleCache()
    profilesDir = mkdtempSync(join(tmpdir(), 'ist-profiles-'))
    // Profiles that declare their role in their own frontmatter.
    writeFileSync(join(profilesDir, 'qa-code.md'), '---\nsessionRole: worker\n---\n# QA Code\n')
    writeFileSync(join(profilesDir, 'my-manager.md'), '---\nsessionRole: manager\n---\n# My Manager\n')
    // A role-like profile NAME without any sessionRole frontmatter.
    writeFileSync(join(profilesDir, 'my-worker.md'), '---\n---\n# My Worker\n')
    // Retired `tdaRole` key only — must not resolve.
    writeFileSync(join(profilesDir, 'retired-key.md'), '---\ntdaRole: worker\n---\n# Retired\n')
    // Node-registry-equivalent classifier set, with profilesDir overridden.
    classifiers = [
      { name: 'profileRoleClassifier', classifier: createProfileRoleClassifier({ profilesDir }), priority: PROFILE_ROLE_PRIORITY },
      { name: 'sessionRoleFieldClassifier', classifier: sessionRoleFieldClassifier, priority: SESSION_ROLE_FIELD_PRIORITY },
    ]
  })

  afterEach(() => {
    rmSync(profilesDir, { recursive: true, force: true })
  })

  it('mirrors the classifier built-in set (no name-based fallback)', () => {
    expect(builtinClassifiers().map((c) => c.name)).toEqual(classifiers.map((c) => c.name))
  })

  it("stamps from sessionRole frontmatter: qa-code -> 'worker'", () => {
    expect(resolveSessionRole('qa-code', classifiers)).toBe('worker')
  })

  it("stamps from sessionRole frontmatter: my-manager -> 'manager'", () => {
    expect(resolveSessionRole('my-manager', classifiers)).toBe('manager')
  })

  it('a profile name alone (no sessionRole) resolves to undefined', () => {
    expect(resolveSessionRole('my-worker', classifiers)).toBeUndefined()
  })

  it('ignores the retired tdaRole frontmatter key', () => {
    expect(resolveSessionRole('retired-key', classifiers)).toBeUndefined()
  })

  it('fail-soft: an unknown profile with no file resolves to undefined', () => {
    expect(resolveSessionRole('totally-unknown-profile', classifiers)).toBeUndefined()
  })

  it('returns undefined for an empty/absent profile', () => {
    expect(resolveSessionRole(undefined, classifiers)).toBeUndefined()
    expect(resolveSessionRole('', classifiers)).toBeUndefined()
  })
})
