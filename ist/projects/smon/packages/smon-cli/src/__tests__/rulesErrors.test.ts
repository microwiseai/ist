/**
 * Error-path + --json tests for rules.ts.
 *
 *  - loadUserSafetyOverrides: missing file / malformed JSON / non-array fields
 *    all degrade to empty arrays (never throws).
 *  - `rules list --json` emits a single structured object with the expected
 *    shape and the user overrides read from the (mocked) config file.
 *
 * Home is redirected to a temp dir so the real ~/.ist is never touched.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'

const { TEST_HOME } = vi.hoisted(() => {
  const os = require('node:os')
  const path = require('node:path')
  return { TEST_HOME: path.join(os.tmpdir(), `smon-rules-err-${process.pid}`) }
})

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>()
  return { ...actual, homedir: () => TEST_HOME }
})

import { join } from 'path'
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'fs'
import { Command } from 'commander'
import { loadUserSafetyOverrides, collectRules, registerRulesCommand } from '../cli/rules.js'

const SBOT_DIR = join(TEST_HOME, '.ist', 'sbot')
const CONFIG_FILE = join(SBOT_DIR, 'config.json')

function writeConfig(content: string): void {
  mkdirSync(SBOT_DIR, { recursive: true })
  writeFileSync(CONFIG_FILE, content)
}

function clearConfig(): void {
  if (existsSync(CONFIG_FILE)) rmSync(CONFIG_FILE)
}

beforeEach(() => clearConfig())
afterAll(() => {
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch { /* ignore */ }
})

describe('loadUserSafetyOverrides — error paths', () => {
  it('missing file → empty arrays', () => {
    expect(loadUserSafetyOverrides()).toEqual({ dangerousPatterns: [], safePatterns: [] })
  })

  it('malformed JSON → empty arrays (no throw)', () => {
    writeConfig('{ this is : not json ,,, }')
    expect(() => loadUserSafetyOverrides()).not.toThrow()
    expect(loadUserSafetyOverrides()).toEqual({ dangerousPatterns: [], safePatterns: [] })
  })

  it('non-array fields → coerced to empty arrays', () => {
    writeConfig(JSON.stringify({ dangerousPatterns: 'nope', safePatterns: { a: 1 } }))
    expect(loadUserSafetyOverrides()).toEqual({ dangerousPatterns: [], safePatterns: [] })
  })

  it('valid partial config → returns present arrays', () => {
    writeConfig(JSON.stringify({ safePatterns: ['^ok\\b'] }))
    expect(loadUserSafetyOverrides()).toEqual({ dangerousPatterns: [], safePatterns: ['^ok\\b'] })
  })
})

describe('rules list --json', () => {
  it('emits one structured object with the expected shape + user overrides', async () => {
    writeConfig(JSON.stringify({ dangerousPatterns: ['danger1'], safePatterns: ['safe1', 'safe2'] }))

    const program = new Command()
    registerRulesCommand(program)

    const logs: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((m?: unknown) => {
      logs.push(String(m))
    })
    await program.parseAsync(['node', 'smon', 'rules', 'list', '--json'])
    spy.mockRestore()

    // Single JSON payload.
    expect(logs).toHaveLength(1)
    const parsed = JSON.parse(logs[0])

    // Shape.
    expect(parsed).toHaveProperty('builtin.dangerous')
    expect(parsed).toHaveProperty('builtin.safe')
    expect(parsed).toHaveProperty('builtin.safePath')
    expect(Array.isArray(parsed.autoApprove)).toBe(true)

    // User overrides reflect the config we wrote.
    expect(parsed.userOverrides).toEqual({
      dangerousPatterns: ['danger1'],
      safePatterns: ['safe1', 'safe2'],
    })

    // Source labels.
    expect(parsed.sources.builtin).toContain('getBuiltinRules')
    expect(parsed.sources.userOverrides).toContain('config.json')
    expect(parsed.sources.autoApprove).toContain('allow-patterns.json')

    // collectRules() agrees with the JSON output (same snapshot).
    expect(collectRules().userOverrides).toEqual(parsed.userOverrides)
  })
})
