/**
 * Stage 5: public entry points. Pins what each subpath exposes and that package.json `exports`
 * points at the emitted counterpart of an existing source entry.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { exports: Record<string, { import: string; types: string }> }

describe('package exports', () => {
  it('maps exactly ., ./v1, ./tmux, ./conpty, ./testing to existing source entries', () => {
    expect(Object.keys(pkg.exports).sort()).toEqual(['.', './conpty', './testing', './tmux', './v1'])
    for (const [, e] of Object.entries(pkg.exports)) {
      const src = e.import.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts')
      expect(existsSync(join(root, src)), src).toBe(true)
      expect(e.types).toBe(e.import.replace(/\.js$/, '.d.ts'))
    }
  })

  it('/v1: neutral surface only (factory, guard, types/errors) — no concrete backend', async () => {
    const v1 = await import('./v1/index.js')
    for (const k of ['createTerminalBackend', 'assertBackend', 'INTERFACE_VERSION', 'DEFAULT_TIMEOUTS', 'CAPABILITY_PATHS', 'KEY_NAMES', 'TerminalError', 'SessionNotFoundError', 'ServerUnavailableError', 'TimeoutError', 'InvalidNameError', 'InvalidOptionError', 'CapabilityUnsupportedError', 'CommandFailedError', 'stripAnsi']) {
      expect(v1, k).toHaveProperty(k)
    }
    for (const k of ['TmuxCore', 'ConPtyCore', 'TmuxBackend', 'ConPtyBackend', 'defaultExecutor', 'createTmuxExtensions']) expect(v1, k).not.toHaveProperty(k)
    expect(v1.CAPABILITY_PATHS).toContain('input.keyNames')
  })

  it('/tmux keeps the 0.4 TmuxBackend exports and adds TmuxCore + createTmuxExtensions', async () => {
    const t = await import('./tmux-entry.js')
    const legacy = await import('./tmux/TmuxBackend.js')
    for (const k of Object.keys(legacy)) expect(t, k).toHaveProperty(k)
    for (const k of ['TmuxCore', 'createTmuxExtensions', 'TMUX_EXTENSION_FEATURES']) expect(t, k).toHaveProperty(k)
  })

  it('/conpty keeps the 0.4 ConPtyBackend exports and adds ConPtyCore + resolveWin32Argv', async () => {
    const c = await import('./conpty-entry.js')
    const legacy = await import('./conpty/ConPtyBackend.js')
    for (const k of Object.keys(legacy)) expect(c, k).toHaveProperty(k)
    for (const k of ['ConPtyCore', 'resolveWin32Argv']) expect(c, k).toHaveProperty(k)
  })

  it('/testing exposes the executor seam + shell-word helpers only', async () => {
    const t = await import('./testing.js')
    expect(Object.keys(t).sort()).toEqual(['ShellSyntaxError', 'defaultExecutor', 'dqUnescape', 'shellWords'])
  })

  it('root (0.4 surface) is unchanged by v1', async () => {
    const r = await import('./index.js')
    for (const k of ['pickBackend', 'TmuxBackend', 'ConPtyBackend', 'isDaemonUnreachable', 'defaultExecutor', 'requireFeatures']) expect(r, k).toHaveProperty(k)
    expect(r).not.toHaveProperty('createTerminalBackend')
  })
})
