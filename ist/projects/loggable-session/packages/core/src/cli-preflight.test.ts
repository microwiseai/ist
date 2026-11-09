/**
 * CLI preflight target resolution — adapter launch prefix (resolveLaunchPrefix, duck-typed).
 * Real filesystem (temp dir) + PATH stub; no mocks of fs / find-executable.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { checkCliPreflight, resolveCliPreflightTarget, cliPreflightErrorMessage } from './cli-preflight'
import * as publicApi from './index'

let dir: string
let exe: string

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-preflight-'))
  exe = path.join(dir, 'lg-agy')
  fs.writeFileSync(exe, '#!/bin/sh\nexit 0\n')
  fs.chmodSync(exe, 0o755)
})
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))
afterEach(() => vi.unstubAllEnvs())

describe('checkCliPreflight — resolveLaunchPrefix present', () => {
  it('absolute prefix[0] that exists → ok, checked = that path (command not on PATH is irrelevant)', () => {
    vi.stubEnv('PATH', '/nonexistent')
    const r = checkCliPreflight({ command: 'agy', resolveLaunchPrefix: () => [exe, '--flag'] })
    expect(r).toMatchObject({ ok: true, checked: exe })
  })

  it('absolute prefix[0] that does not exist → not ok, checked = that path', () => {
    const missing = path.join(dir, 'missing-agy')
    const r = checkCliPreflight({ command: 'lg-agy', resolveLaunchPrefix: () => [missing] })
    expect(r).toMatchObject({ ok: false, checked: missing })
  })

  it('win32-style absolute prefix[0] is treated as a path (existsSync), not a PATH lookup', () => {
    const winPath = 'C:\\Users\\nobody\\AppData\\Local\\agy\\bin\\agy.exe'
    const r = checkCliPreflight({ command: 'agy', resolveLaunchPrefix: () => [winPath] })
    expect(r).toMatchObject({ ok: false, checked: winPath })
  })

  it('bare-name prefix[0] → findExecutable(name) on PATH', () => {
    vi.stubEnv('PATH', dir)
    expect(checkCliPreflight({ command: 'other', resolveLaunchPrefix: () => ['lg-agy'] }))
      .toMatchObject({ ok: true, checked: 'lg-agy' })
    vi.stubEnv('PATH', '/nonexistent')
    expect(checkCliPreflight({ command: 'other', resolveLaunchPrefix: () => ['lg-agy'] }))
      .toMatchObject({ ok: false, checked: 'lg-agy' })
  })

  it('method throws → falls back to findExecutable(adapter.command)', () => {
    vi.stubEnv('PATH', dir)
    const r = checkCliPreflight({ command: 'lg-agy', resolveLaunchPrefix: () => { throw new Error('boom') } })
    expect(r).toMatchObject({ ok: true, checked: 'lg-agy' })
  })

  it('method returns [] → falls back to findExecutable(adapter.command)', () => {
    vi.stubEnv('PATH', '/nonexistent')
    const r = checkCliPreflight({ command: 'lg-agy', resolveLaunchPrefix: () => [] })
    expect(r).toMatchObject({ ok: false, checked: 'lg-agy' })
  })
})

describe('checkCliPreflight — resolveExecutable (step ②)', () => {
  it('prefix absent → resolveExecutable() absolute path: existsSync', () => {
    vi.stubEnv('PATH', '/nonexistent')
    expect(checkCliPreflight({ command: 'agy', resolveExecutable: () => exe }))
      .toMatchObject({ ok: true, checked: exe })
    const missing = path.join(dir, 'missing-agy')
    expect(checkCliPreflight({ command: 'lg-agy', resolveExecutable: () => missing }))
      .toMatchObject({ ok: false, checked: missing })
  })

  it('prefix absent → resolveExecutable() bare name: findExecutable', () => {
    vi.stubEnv('PATH', dir)
    expect(checkCliPreflight({ command: 'other', resolveExecutable: () => 'lg-agy' }))
      .toMatchObject({ ok: true, checked: 'lg-agy' })
  })

  it('prefix throws / empty → resolveExecutable() is used', () => {
    vi.stubEnv('PATH', '/nonexistent')
    expect(checkCliPreflight({
      command: 'lg-agy',
      resolveLaunchPrefix: () => { throw new Error('boom') },
      resolveExecutable: () => exe,
    })).toMatchObject({ ok: true, checked: exe })
    expect(checkCliPreflight({ command: 'lg-agy', resolveLaunchPrefix: () => [], resolveExecutable: () => exe }))
      .toMatchObject({ ok: true, checked: exe })
  })

  it('prefix wins over resolveExecutable when both present', () => {
    const missing = path.join(dir, 'missing-agy')
    expect(checkCliPreflight({ command: 'lg-agy', resolveLaunchPrefix: () => [missing], resolveExecutable: () => exe }))
      .toMatchObject({ ok: false, checked: missing })
  })

  it('resolveExecutable throws / returns non-string → adapter.command', () => {
    vi.stubEnv('PATH', dir)
    expect(checkCliPreflight({ command: 'lg-agy', resolveExecutable: () => { throw new Error('boom') } }))
      .toMatchObject({ ok: true, checked: 'lg-agy' })
    expect(checkCliPreflight({ command: 'lg-agy', resolveExecutable: () => undefined }))
      .toMatchObject({ ok: true, checked: 'lg-agy' })
    expect(checkCliPreflight({ command: 'lg-agy', resolveExecutable: () => '' }))
      .toMatchObject({ ok: true, checked: 'lg-agy' })
  })
})

describe('checkCliPreflight — resolveLaunchPrefix absent (regression)', () => {
  it('uses findExecutable(adapter.command)', () => {
    vi.stubEnv('PATH', dir)
    expect(checkCliPreflight({ command: 'lg-agy' })).toMatchObject({ ok: true, checked: 'lg-agy' })
    vi.stubEnv('PATH', '/nonexistent')
    expect(checkCliPreflight({ command: 'lg-agy' })).toMatchObject({ ok: false, checked: 'lg-agy' })
  })
})

describe('checkCliPreflight — full result shape (public API)', () => {
  it('exported from the package index', () => {
    expect(publicApi.checkCliPreflight).toBe(checkCliPreflight)
    expect(publicApi.resolveCliPreflightTarget).toBe(resolveCliPreflightTarget)
    expect(publicApi.cliPreflightErrorMessage).toBe(cliPreflightErrorMessage)
  })

  it('launchPrefix absolute: exists / missing', () => {
    expect(checkCliPreflight({ command: 'x', resolveLaunchPrefix: () => [exe] })).toEqual({
      ok: true, checked: exe, source: 'launchPrefix', method: 'exists', resolvedPath: exe,
    })
    const missing = path.join(dir, 'nope')
    expect(checkCliPreflight({ command: 'x', resolveLaunchPrefix: () => [missing] })).toEqual({
      ok: false, checked: missing, source: 'launchPrefix', method: 'exists', reason: `'${missing}' does not exist`,
    })
  })

  it('resolveExecutable bare name → PATH lookup, resolvedPath = PATH hit', () => {
    vi.stubEnv('PATH', dir)
    expect(checkCliPreflight({ command: 'x', resolveExecutable: () => 'lg-agy' })).toEqual({
      ok: true, checked: 'lg-agy', source: 'resolveExecutable', method: 'path', resolvedPath: exe,
    })
  })

  it('command fallback missing → reason', () => {
    vi.stubEnv('PATH', '/nonexistent')
    expect(checkCliPreflight({ command: 'lg-agy' })).toEqual({
      ok: false, checked: 'lg-agy', source: 'command', method: 'path', reason: `'lg-agy' not found in PATH`,
    })
  })

  it('resolveCliPreflightTarget order: prefix[0] → resolveExecutable → command', () => {
    expect(resolveCliPreflightTarget({ command: 'c', resolveLaunchPrefix: () => ['p'], resolveExecutable: () => 'e' }))
      .toEqual({ target: 'p', source: 'launchPrefix' })
    expect(resolveCliPreflightTarget({ command: 'c', resolveLaunchPrefix: () => [], resolveExecutable: () => 'e' }))
      .toEqual({ target: 'e', source: 'resolveExecutable' })
    expect(resolveCliPreflightTarget({ command: 'c', resolveExecutable: () => { throw new Error('x') } }))
      .toEqual({ target: 'c', source: 'command' })
  })

  it('cliPreflightErrorMessage = start() error text (unchanged)', () => {
    expect(cliPreflightErrorMessage({ checked: 'agy' }, 'agy')).toBe(
      `CLI binary 'agy' is not installed or not in PATH.\nInstall the 'agy' CLI and ensure it is available in your PATH.`,
    )
  })
})
