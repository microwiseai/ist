/**
 * Tests for `smon config` — WS2 discoverability:
 *  - approverCli is a first-class `config set` key (validated via KNOWN_APPROVER_CLIS)
 *  - get/list expose all valid keys + current values
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { join } from 'path'
import { mkdirSync, rmSync, existsSync, readFileSync } from 'fs'
import { tmpdir } from 'os'

const TEST_DIR = join(tmpdir(), `smon-cli-config-test-${process.pid}`)
const CONFIG_FILE = join(TEST_DIR, '.ist', 'smon', 'config.json')

vi.mock('os', async () => {
  const actual = await vi.importActual('os')
  return { ...actual, homedir: () => TEST_DIR }
})

const { registerConfigCommand, KNOWN_APPROVER_CLIS, KNOWN_STRATEGIES, resolveStuckThresholds, DEFAULT_JUDGMENT_TIMEOUT_MS, DEFAULT_ABANDONED_WAITING_MS } = await import('../cli/config.js')
const { Command } = await import('commander')

/** Build a fresh program with the config command registered. */
function makeProgram() {
  const program = new (Command as any)()
  program.exitOverride() // throw instead of process.exit so we can assert failures
  registerConfigCommand(program as any)
  return program
}

async function run(args: string[]) {
  const program = makeProgram()
  await program.parseAsync(['node', 'smon', ...args])
}

function readConfig(): any {
  return JSON.parse(readFileSync(CONFIG_FILE, 'utf-8'))
}

describe('smon config (WS2 discoverability)', () => {
  let exitSpy: any
  let logSpy: any
  let errSpy: any

  beforeEach(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true })
    mkdirSync(TEST_DIR, { recursive: true })
    // process.exit(1) on validation failure → throw so the test can catch it
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code}`)
    }) as any)
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true })
  })

  it('exposes shared validation constants', () => {
    expect(KNOWN_APPROVER_CLIS).toEqual(['claude', 'codex', 'cursor', 'gemini'])
    // WS3: strategy set is the 3-value entry tier + notify-only + legacy aliases.
    expect(KNOWN_STRATEGIES).toEqual([
      'gate-only',
      'gate-then-bot',
      'bot-first',
      'notify-only',
      'deterministic',
      'session',
      'bot',
    ])
  })

  it('accepts `config set promptCapture.enabled false|true` and persists it (nested)', async () => {
    await run(['config', 'set', 'promptCapture.enabled', 'false'])
    expect(readConfig().promptCapture).toEqual({ enabled: false })
    await run(['config', 'set', 'promptCapture.enabled', 'true'])
    expect(readConfig().promptCapture).toEqual({ enabled: true })
    await expect(run(['config', 'set', 'promptCapture.enabled', 'maybe'])).rejects.toThrow('process.exit:1')
  })

  it('accepts `config set approverCli codex` and persists it', async () => {
    await run(['config', 'set', 'approverCli', 'codex'])
    expect(readConfig().approverCli).toBe('codex')
  })

  it('rejects an invalid approverCli value', async () => {
    await expect(run(['config', 'set', 'approverCli', 'bogus'])).rejects.toThrow('process.exit:1')
    const msg = errSpy.mock.calls.flat().join(' ')
    expect(msg).toContain('approverCli must be one of')
    expect(msg).toContain('claude, codex, cursor, gemini')
  })

  it('validates strategy against the WS3 3-value set (+ legacy aliases)', async () => {
    // Canonical 3 values are accepted and persisted.
    await run(['config', 'set', 'strategy', 'gate-then-bot'])
    expect(readConfig().defaultStrategy).toBe('gate-then-bot')
    await run(['config', 'set', 'strategy', 'bot-first'])
    expect(readConfig().defaultStrategy).toBe('bot-first')
    // Legacy aliases remain accepted for backward compatibility.
    await run(['config', 'set', 'strategy', 'session'])
    expect(readConfig().defaultStrategy).toBe('session')
    // Genuinely unknown values are still rejected.
    await expect(run(['config', 'set', 'strategy', 'nonsense'])).rejects.toThrow('process.exit:1')
  })

  it('`config get approverCli` reports the current value', async () => {
    await run(['config', 'set', 'approverCli', 'gemini'])
    logSpy.mockClear()
    await run(['config', 'get', 'approverCli'])
    expect(logSpy.mock.calls.flat().join(' ')).toContain('gemini')
  })

  it('`config list` shows approverCli and valid keys', async () => {
    await run(['config', 'list'])
    const out = logSpy.mock.calls.flat().join('\n')
    expect(out).toContain('strategy')
    expect(out).toContain('server')
    expect(out).toContain('approverCli')
    expect(out).toContain('Valid keys')
  })

  it('selfWatch: set/get/list, validated as true|false, default false', async () => {
    await run(['config', 'get', 'selfWatch'])
    expect(logSpy.mock.calls.flat().join(' ')).toContain('false (default)')
    await run(['config', 'set', 'selfWatch', 'true'])
    expect(readConfig().selfWatch).toBe(true)
    logSpy.mockClear()
    await run(['config', 'get', 'selfWatch'])
    expect(logSpy.mock.calls.flat().join(' ')).toBe('true')
    await run(['config', 'set', 'selfWatch', 'false'])
    expect(readConfig().selfWatch).toBe(false)
    logSpy.mockClear()
    await run(['config', 'list'])
    const out = logSpy.mock.calls.flat().join('\n')
    expect(out).toContain('selfWatch = false')
    expect(out).toContain('selfWatch (true|false)')
    await expect(run(['config', 'set', 'selfWatch', 'yes'])).rejects.toThrow('process.exit:1')
    expect(errSpy.mock.calls.flat().join(' ')).toContain('selfWatch must be true or false')
    expect(readConfig().selfWatch).toBe(false)
  })

  it('unknown key error lists selfWatch', async () => {
    await expect(run(['config', 'set', 'nope', 'x'])).rejects.toThrow('process.exit:1')
    expect(errSpy.mock.calls.flat().join(' ')).toContain('selfWatch')
  })

  it('judgmentTimeoutMs / abandonedWaitingMs: set persists integers, get shows default when unset, invalid rejected', async () => {
    await run(['config', 'get', 'judgmentTimeoutMs'])
    await run(['config', 'get', 'abandonedWaitingMs'])
    expect(logSpy.mock.calls.map((c: any[]) => c[0])).toEqual(['120000 (default)', '180000 (default)'])
    await run(['config', 'set', 'judgmentTimeoutMs', '90000'])
    await run(['config', 'set', 'abandonedWaitingMs', '0'])
    expect(readConfig()).toMatchObject({ judgmentTimeoutMs: 90000, abandonedWaitingMs: 0 })
    logSpy.mockClear()
    await run(['config', 'get', 'judgmentTimeoutMs'])
    expect(logSpy.mock.calls[0][0]).toBe('90000')
    for (const bad of ['abc', '2m', '1.5']) {
      await expect(run(['config', 'set', 'judgmentTimeoutMs', bad])).rejects.toThrow('process.exit:1')
      await expect(run(['config', 'set', 'abandonedWaitingMs', bad])).rejects.toThrow('process.exit:1')
    }
    expect(readConfig()).toMatchObject({ judgmentTimeoutMs: 90000, abandonedWaitingMs: 0 })
  })

  it('config list shows both stuck thresholds', async () => {
    await run(['config', 'list'])
    const out = logSpy.mock.calls.map((c: any[]) => c[0]).join('\n')
    expect(out).toContain('judgmentTimeoutMs = 120000 (default)')
    expect(out).toContain('abandonedWaitingMs = 180000 (default)')
  })
})

describe('resolveStuckThresholds', () => {
  it('defaults 120000 / 180000 when unset', () => {
    expect(DEFAULT_JUDGMENT_TIMEOUT_MS).toBe(120000)
    expect(DEFAULT_ABANDONED_WAITING_MS).toBe(180000)
    expect(resolveStuckThresholds({})).toEqual({
      judgmentTimeoutMs: 120000, abandonedWaitingMs: 180000,
      source: { judgmentTimeoutMs: 'default', abandonedWaitingMs: 'default' }, warnings: [],
    })
  })
  it('uses config values (0 = off kept)', () => {
    const t = resolveStuckThresholds({ judgmentTimeoutMs: 60000, abandonedWaitingMs: 0 })
    expect(t).toMatchObject({ judgmentTimeoutMs: 60000, abandonedWaitingMs: 0, source: { judgmentTimeoutMs: 'config', abandonedWaitingMs: 'config' } })
  })
  it('invalid config value → default + warning', () => {
    const t = resolveStuckThresholds({ judgmentTimeoutMs: -5 as any, abandonedWaitingMs: '3m' as any })
    expect(t.judgmentTimeoutMs).toBe(120000)
    expect(t.abandonedWaitingMs).toBe(180000)
    expect(t.warnings).toHaveLength(2)
  })
})

describe('config selfWatchEscalateTo (B2)', () => {
  let logSpy: any
  beforeEach(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true })
    mkdirSync(TEST_DIR, { recursive: true })
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`process.exit:${code}`) }) as any)
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => { vi.restoreAllMocks(); if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true }) })

  it('no built-in default; set / get / unset with ""; invalid rejected', async () => {
    await run(['config', 'get', 'selfWatchEscalateTo'])
    expect(logSpy.mock.calls.at(-1)[0]).toBe('(not set — the manager itself)')
    await run(['config', 'set', 'selfWatchEscalateTo', 'top-mgr'])
    expect(readConfig().selfWatchEscalateTo).toBe('top-mgr')
    await expect(run(['config', 'set', 'selfWatchEscalateTo', 'a b'])).rejects.toThrow('process.exit:1')
    await run(['config', 'set', 'selfWatchEscalateTo', ''])
    expect('selfWatchEscalateTo' in readConfig()).toBe(false)
  })
})

