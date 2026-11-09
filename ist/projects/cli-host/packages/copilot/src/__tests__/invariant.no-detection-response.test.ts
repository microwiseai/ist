/**
 * INVARIANT (design 10 §2.1, §2.5): @ist/cli-host-copilot carries ZERO detection
 * and ZERO response knowledge — no dependency, no type, no member, no export.
 * Adapted from @ist/cli-host-core src/__tests__/invariant.no-detection-response.test.ts
 * (the only allowed runtime dependency is @ist/cli-host-core).
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { execSync } from 'node:child_process'
import * as api from '../index'
import { CopilotCliHost } from '../CopilotCliHost'

const PKG_ROOT = path.resolve(__dirname, '..', '..')
const SRC = path.join(PKG_ROOT, 'src')

/** Identifiers owned by the detection / response domains. */
const FORBIDDEN_IDENTIFIERS = [
  // detection
  'getStatusPatternProvider',
  'statusPatternProvider',
  'IStatusPatternProvider',
  'IExtendedPatternProvider',
  'StatusPattern',
  'StatusDetail',
  'PermissionRequest',
  'LegacyCompatProvider',
  'toLegacyCompatProvider',
  'extractPermissionRequest',
  'canFire',
  // response
  'getApprovalKeys',
  'ApprovalKey',
  'ApprovalKeyMap',
  'getStartupPromptHandlers',
  'StartupPromptHandler'
]

/** Package-name patterns of forbidden dependencies. */
const FORBIDDEN_DEP = /^@ist\/(patterns-|detection-|detector-|response-|adapters-|core$|smon)/

function listSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name === '__tests__') continue
      out.push(...listSourceFiles(p))
    } else if (/\.ts$/.test(e.name) && !/\.(test|spec)\.ts$/.test(e.name)) {
      out.push(p)
    }
  }
  return out
}

describe('invariant: no detection / response in cli-host-copilot', () => {
  it('package.json declares no detection/response/patterns/adapters dependency', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'))
    const all = {
      ...pkg.dependencies,
      ...pkg.peerDependencies,
      ...pkg.optionalDependencies,
      ...pkg.devDependencies
    }
    const bad = Object.keys(all).filter((n) => FORBIDDEN_DEP.test(n))
    expect(bad).toEqual([])
    // the only runtime dependency is @ist/cli-host-core
    expect(Object.keys(pkg.dependencies ?? {})).toEqual(['@ist/cli-host-core'])
    expect(Object.keys(pkg.peerDependencies ?? {})).toEqual([])
  })

  it('no source file imports an @ist package other than @ist/cli-host-core', () => {
    const offenders: string[] = []
    const re = /(?:from\s+|require\()\s*['"](@ist\/[^'"]+)['"]/g
    for (const f of listSourceFiles(SRC)) {
      const text = fs.readFileSync(f, 'utf8')
      for (const m of text.matchAll(re)) {
        if (!/^@ist\/cli-host-core(\/.*)?$/.test(m[1])) offenders.push(`${path.relative(SRC, f)}: ${m[1]}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('no source file mentions a detection/response identifier', () => {
    const offenders: string[] = []
    for (const f of listSourceFiles(SRC)) {
      const text = fs.readFileSync(f, 'utf8')
      for (const id of FORBIDDEN_IDENTIFIERS) {
        if (new RegExp(`\\b${id}\\b`).test(text)) offenders.push(`${path.relative(SRC, f)}: ${id}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('public runtime exports contain no detection/response symbol', () => {
    const names = Object.keys(api)
    const bad = names.filter((n) => FORBIDDEN_IDENTIFIERS.some((id) => n.includes(id)))
    expect(bad).toEqual([])
  })

  it('CopilotCliHost instances expose no detection/response member', () => {
    const h = new CopilotCliHost() as unknown as Record<string, unknown>
    for (const m of ['getStatusPatternProvider', 'getApprovalKeys', 'getStartupPromptHandlers', 'statusPatternProvider']) {
      expect(h[m], m).toBeUndefined()
      expect(m in CopilotCliHost.prototype, m).toBe(false)
    }
  })

  it('installed dependency tree contains no patterns-*/detection/response package', () => {
    const istDir = path.join(PKG_ROOT, 'node_modules', '@ist')
    const installed = fs.existsSync(istDir) ? fs.readdirSync(istDir) : []
    expect(installed.filter((n) => FORBIDDEN_DEP.test(`@ist/${n}`))).toEqual([])
    const ls = execSync('npm ls --all --parseable 2>/dev/null || true', { cwd: PKG_ROOT, encoding: 'utf8' })
    expect(ls.split('\n').filter((l) => /[\\/]@ist[\\/](patterns-|detection-|detector-|response-|adapters-)/.test(l))).toEqual([])
  }, 60_000) // `npm ls --all` can exceed the 5s default on a cold cache

  it('built declarations (if present) contain no detection/response identifier', () => {
    const dist = path.join(PKG_ROOT, 'dist')
    if (!fs.existsSync(dist)) return
    const offenders: string[] = []
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name)
        if (e.isDirectory()) walk(p)
        else if (e.name.endsWith('.d.ts')) {
          const text = fs.readFileSync(p, 'utf8')
          for (const id of FORBIDDEN_IDENTIFIERS) {
            if (new RegExp(`\\b${id}\\b`).test(text)) offenders.push(`${path.relative(dist, p)}: ${id}`)
          }
        }
      }
    }
    walk(dist)
    expect(offenders).toEqual([])
  })
})
