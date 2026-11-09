import { describe, it, expect } from 'vitest'
import { AutoApproveRules } from '../autoApproveRules.js'

describe('AutoApproveRules', () => {
  it('matches a target against a configured regex rule (case-insensitive)', () => {
    const rules = new AutoApproveRules(['^git status'])
    expect(rules.match('git status')).toBe('^git status')
    expect(rules.match('GIT STATUS')).toBe('^git status')
    expect(rules.match('rm -rf /')).toBeNull()
  })

  it('returns null for empty rule set or undefined target', () => {
    const rules = new AutoApproveRules()
    expect(rules.match('anything')).toBeNull()
    expect(new AutoApproveRules(['x']).match(undefined)).toBeNull()
  })

  it('ignores invalid regex patterns but keeps valid ones', () => {
    const rules = new AutoApproveRules(['(unclosed', 'valid-\\d+'])
    expect(rules.size).toBe(1)
    expect(rules.match('valid-42')).toBe('valid-\\d+')
  })

  it('replacePatterns atomically swaps the rule set', () => {
    const rules = new AutoApproveRules(['old'])
    rules.replacePatterns(['new-a', 'new-b'])
    expect(rules.getPatterns().sort()).toEqual(['new-a', 'new-b'])
    expect(rules.match('old')).toBeNull()
    expect(rules.match('new-a')).toBe('new-a')
  })

  it('add / remove individual rules', () => {
    const rules = new AutoApproveRules()
    expect(rules.addPattern('foo')).toBe(true)
    expect(rules.addPattern('(bad')).toBe(false)
    expect(rules.match('foobar')).toBe('foo')
    expect(rules.removePattern('foo')).toBe(true)
    expect(rules.removePattern('foo')).toBe(false)
    expect(rules.match('foobar')).toBeNull()
  })
})
