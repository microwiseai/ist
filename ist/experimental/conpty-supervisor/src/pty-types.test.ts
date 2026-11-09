import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { loadNodePty, nodePtyOrigin, NODE_PTY_VERSION, vendorNodePtyDir } from './pty-types.js'

const saved = process.env.IST_NODE_PTY_SOURCE
afterEach(() => {
  if (saved === undefined) delete process.env.IST_NODE_PTY_SOURCE
  else process.env.IST_NODE_PTY_SOURCE = saved
})

describe('loadNodePty sources (D14: module → vendor)', () => {
  it.skipIf(process.platform === 'win32')('auto on non-win32 uses regular module resolution only', () => {
    delete process.env.IST_NODE_PTY_SOURCE
    const m = loadNodePty()
    expect(typeof m.spawn).toBe('function')
    expect(nodePtyOrigin()?.source).toBe('module')
  })

  it('a removed/unknown source value falls back to auto (no download path exists)', () => {
    process.env.IST_NODE_PTY_SOURCE = 'download'
    if (process.platform !== 'win32') {
      loadNodePty()
      expect(nodePtyOrigin()?.source).toBe('module')
    }
  })

  it('vendor dir resolves to <pkg>/vendor/node-pty', () => {
    expect(vendorNodePtyDir().replace(/[\\/]+$/, '')).toMatch(/vendor[\\/]node-pty$/)
  })

  it('NODE_PTY_VERSION equals the exact node-pty devDependency (what gets vendored)', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(pkg.devDependencies['node-pty']).toBe(NODE_PTY_VERSION)
    expect(pkg.optionalDependencies?.['node-pty']).toBeUndefined()
  })
})
