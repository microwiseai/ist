/**
 * find-executable — parity with the legacy CLI preflight (`which <cli>` via execSync).
 *
 * Gate 5 (error behavior): the preflight only cares found / not-found. Each case runs the REAL
 * `which` with the same PATH and compares. Plus the PATHEXT (where.exe-style) extension search,
 * simulated on Linux with an explicit env. Temp dirs are left in place (no recursive delete).
 */
import { describe, it, expect } from 'vitest'
import { execFileSync, execSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { findExecutable } from './find-executable'

// Absolute path: the cases override PATH, which would otherwise hide `which` itself.
let WHICH = ''
try {
  WHICH = execSync('command -v which', { encoding: 'utf-8' }).trim()
} catch {
  WHICH = ''
}
const hasWhich = WHICH.startsWith('/')

function whichFinds(name: string, PATH: string, cwd?: string): boolean {
  try {
    execFileSync(WHICH, [name], { stdio: 'ignore', env: { ...process.env, PATH }, cwd })
    return true
  } catch {
    return false
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-findexe-'))
const exe = path.join(dir, 'lg-tool')
const noexec = path.join(dir, 'lg-noexec')
fs.writeFileSync(exe, '#!/bin/sh\n', { mode: 0o755 })
fs.writeFileSync(noexec, 'x', { mode: 0o644 })
fs.mkdirSync(path.join(dir, 'lg-subdir'))

describe.skipIf(!hasWhich)('findExecutable ≡ which (found / not found)', () => {
  const cases: Array<[string, string]> = [
    ['sh', process.env.PATH ?? ''],
    ['node', process.env.PATH ?? ''],
    ['definitely-not-a-binary-xyz', process.env.PATH ?? ''],
    ['lg-tool', `/nonexistent:${dir}`],
    ['lg-noexec', dir],
    ['lg-subdir', dir],
    [exe, ''],
    [noexec, ''],
    ['lg-tool', ''],
  ]
  for (const [name, PATH] of cases) {
    it(`${name} with PATH=${PATH.length > 40 ? PATH.slice(0, 40) + '…' : PATH || '(empty)'}`, () => {
      expect(findExecutable(name, { PATH }) !== null).toBe(whichFinds(name, PATH))
    })
  }

  it('empty PATH entry means the current directory (like which)', () => {
    const prev = process.cwd()
    process.chdir(dir)
    try {
      expect(findExecutable('lg-tool', { PATH: `/nonexistent:` }) !== null).toBe(whichFinds('lg-tool', '/nonexistent:', dir))
      expect(findExecutable('lg-tool', { PATH: `/nonexistent:` })).not.toBeNull()
    } finally {
      process.chdir(prev)
    }
  })
})

describe('findExecutable — PATHEXT (where.exe-style) and cwd', () => {
  it('tries name + each PATHEXT extension when PATHEXT is defined', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-findexe-ext-'))
    fs.writeFileSync(path.join(d, 'claude.CMD'), '', { mode: 0o755 })
    expect(findExecutable('claude', { PATH: d, PATHEXT: '.COM;.EXE;.BAT;.CMD' })).toBe(path.join(d, 'claude.CMD'))
    expect(findExecutable('claude', { PATH: d })).toBeNull()
  })

  it('does not search the current directory unless PATH says so (intended vs where.exe)', () => {
    const prev = process.cwd()
    process.chdir(dir)
    try {
      expect(findExecutable('lg-tool', { PATH: '/nonexistent' })).toBeNull()
    } finally {
      process.chdir(prev)
    }
  })
})
