/**
 * Tests for `smon rules list` (rules.ts)
 *
 * Covers the source-grouping contract without touching the real ~/.ist files:
 *  - built-in rules come from @ist/sbot getBuiltinRules() (non-empty).
 *  - collectRules() exposes all three sources with their labels.
 *  - registerRulesCommand wires a `rules list` subcommand with a `--json` flag.
 */

import { describe, it, expect } from 'vitest'
import { Command } from 'commander'
import { collectRules, registerRulesCommand } from '../cli/rules.js'

describe('rules — collectRules()', () => {
  it('returns built-in dangerous/safe/safePath as non-empty string arrays', () => {
    const rules = collectRules()
    expect(Array.isArray(rules.builtin.dangerous)).toBe(true)
    expect(Array.isArray(rules.builtin.safe)).toBe(true)
    expect(Array.isArray(rules.builtin.safePath)).toBe(true)
    // sbot ships built-in rules, so these are always populated.
    expect(rules.builtin.dangerous.length).toBeGreaterThan(0)
    expect(rules.builtin.safe.length).toBeGreaterThan(0)
    expect(typeof rules.builtin.dangerous[0]).toBe('string')
  })

  it('exposes user-override and auto-approve sources with labels', () => {
    const rules = collectRules()
    expect(rules.userOverrides).toHaveProperty('dangerousPatterns')
    expect(rules.userOverrides).toHaveProperty('safePatterns')
    expect(Array.isArray(rules.autoApprove)).toBe(true)
    expect(rules.sources.builtin).toContain('getBuiltinRules')
    expect(rules.sources.userOverrides).toContain('config.json')
    expect(rules.sources.autoApprove).toContain('allow-patterns.json')
  })
})

describe('rules — registerRulesCommand()', () => {
  it('registers a `rules` command with a `list` subcommand exposing --json', () => {
    const program = new Command()
    registerRulesCommand(program)

    const rulesCmd = program.commands.find((c) => c.name() === 'rules')
    expect(rulesCmd).toBeDefined()

    const listCmd = rulesCmd!.commands.find((c) => c.name() === 'list')
    expect(listCmd).toBeDefined()

    const hasJson = listCmd!.options.some((o) => o.long === '--json')
    expect(hasJson).toBe(true)
  })
})
