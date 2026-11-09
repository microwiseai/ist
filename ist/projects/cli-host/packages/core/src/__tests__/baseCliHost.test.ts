import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BaseCliHost } from '../BaseCliHost'
import { escapeForShell, replacePlaceholders } from '../launch'
import type { CliFeature } from '../launch'
import type { DisplayConfig } from '../display'

class Host extends BaseCliHost {
  readonly type = 'test'
  readonly displayName = 'Test'
  readonly command = 'mycli'
  readonly defaultArgs = ['--headless']
  protected readonly displayConfig: DisplayConfig = { icon: 'x', statusBarColor: 'white', statusBarLabel: 'Test' }
  protected readonly supportedFeatures: CliFeature[] = ['session-id', 'hooks']
  constructor(private readonly sidArg?: string) { super() }
  getSessionIdArg(): string | undefined { return this.sidArg }
  esc(s: string): string { return this.escapeForShell(s) }
  ph(s: string, n?: string): string { return this.replacePlaceholders(s, { sessionName: n }) }
}

const ECHO = path.join(os.tmpdir(), `argv-echo-clihost-${process.pid}.cjs`)
beforeAll(() => fs.writeFileSync(ECHO, 'process.stdout.write("ARGV_JSON="+JSON.stringify(process.argv.slice(2)))'))
afterAll(() => { try { fs.unlinkSync(ECHO) } catch { /* ignore */ } })

describe('BaseCliHost launch defaults', () => {
  it('buildCommand: command + defaultArgs + session + extra', () => {
    expect(new Host('--resume').buildCommand({ sessionId: 's', extraArgs: ['-v'] }))
      .toBe('mycli --headless --resume s -v')
    expect(new Host().buildCommand({ sessionId: 's' })).toBe('mycli --headless')
  })

  it('buildArgs: clean argv, real spawn keeps spaced value intact', () => {
    const argv = new Host('--resume').buildArgs({ sessionId: 'sid', extraArgs: ['--x', 'one two  three'] })
    expect(argv).toEqual(['mycli', '--headless', '--resume', 'sid', '--x', 'one two  three'])
    const r = spawnSync(process.execPath, [ECHO, ...argv.slice(1)], { encoding: 'utf8' })
    expect(JSON.parse(r.stdout.replace(/^ARGV_JSON=/, ''))).toEqual(argv.slice(1))
  })

  it('supportsFeature / getDisplayConfig copy / getInstallHint / generateSessionId', async () => {
    const h = new Host()
    expect(h.supportsFeature('hooks')).toBe(true)
    expect(h.supportsFeature('mcp')).toBe(false)
    const d = h.getDisplayConfig()
    d.icon = 'mutated'
    expect(h.getDisplayConfig().icon).toBe('x')
    expect(h.getInstallHint()).toBeUndefined()
    expect(await h.generateSessionId()).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('resolveLaunchPrefix default [command]; getInheritedEnvToClear default []', () => {
    const h = new Host()
    expect(h.resolveLaunchPrefix()).toEqual(['mycli'])
    expect(h.getInheritedEnvToClear()).toEqual([])
  })

  it('escapeForShell / replacePlaceholders (method + pure fn)', () => {
    const h = new Host()
    expect(h.esc("it's")).toBe("it'\\''s")
    expect(escapeForShell("it's")).toBe("it'\\''s")
    expect(h.ph('hi {{SESSION_NAME}}', 'S1')).toBe('hi S1')
    expect(replacePlaceholders('{{SESSION_NAME}}', {})).toBe('{{SESSION_NAME}}')
  })
})
