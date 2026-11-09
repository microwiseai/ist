/**
 * REAL-SPAWN test — BaseAdapter.buildArgs() default (used by gemini/cursor and any adapter
 * without an override). Verifies the default argv shape and that values survive a real spawn
 * (no shell). Owner policy: real over mock-theater.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BaseAdapter } from '../BaseAdapter'
import type { DisplayConfig, CliFeature, IStatusPatternProvider } from '../types'

const ECHO = path.join(os.tmpdir(), `argv-echo-core-${process.pid}.cjs`)
beforeAll(() => {
  fs.writeFileSync(ECHO, 'process.stdout.write("ARGV_JSON="+JSON.stringify(process.argv.slice(2)))')
})
afterAll(() => { try { fs.unlinkSync(ECHO) } catch { /* ignore */ } })
function spawnAndReadArgv(args: string[]): string[] {
  const r = spawnSync(process.execPath, [ECHO, ...args], { encoding: 'utf8' })
  const m = r.stdout.match(/ARGV_JSON=(.*)$/s)
  if (!m) throw new Error('no ARGV_JSON: ' + r.stdout + r.stderr)
  return JSON.parse(m[1])
}

// Minimal concrete adapter to exercise the BaseAdapter default (mirrors gemini/cursor shape).
class TestAdapter extends BaseAdapter {
  readonly type = 'test'
  readonly displayName = 'Test'
  readonly command = 'mycli'
  readonly defaultArgs = ['--headless']
  private readonly sidArg: string | undefined
  constructor(sidArg?: string) { super(); this.sidArg = sidArg }
  getSessionIdArg(): string | undefined { return this.sidArg }
  protected readonly displayConfig: DisplayConfig = { icon: 'x', statusBarColor: 'white', statusBarLabel: 'Test' }
  protected readonly supportedFeatures: CliFeature[] = []
  protected readonly statusPatternProvider: IStatusPatternProvider = {} as IStatusPatternProvider
}

describe('BaseAdapter.buildArgs default — real spawn', () => {
  it('command + defaultArgs + sessionId(if supported) + extraArgs, clean', () => {
    const a = new TestAdapter('--resume')
    const argv = a.buildArgs({ sessionId: 'sid', extraArgs: ['--flag', 'a value with spaces'] })
    expect(argv).toEqual(['mycli', '--headless', '--resume', 'sid', '--flag', 'a value with spaces'])
  })

  it('no sessionId arg → session id omitted', () => {
    const a = new TestAdapter(undefined)
    expect(a.buildArgs({ sessionId: 'ignored' })).toEqual(['mycli', '--headless'])
  })

  it('REAL SPAWN: spaced extraArg stays one intact element', () => {
    const a = new TestAdapter('--resume')
    const argv = a.buildArgs({ sessionId: 'sid', extraArgs: ['--x', 'one two  three'] })
    const received = spawnAndReadArgv(argv.slice(1))
    expect(received).toEqual(argv.slice(1))
    expect(received[received.indexOf('--x') + 1]).toBe('one two  three')
  })
})
