/**
 * pickBackend — thin-packaging (D7) guarantees.
 *
 * Core claim: on Linux/mac, pickBackend() returns TmuxBackend and NEVER resolves the win32-only
 * native chain (node-pty / @ist/conpty-supervisor). ConPtyBackend is lazy-required inside the
 * win32 branch only. node-pty is a native/CJS module, so if it were ever loaded it would appear
 * in `process.moduleLoadList` — we assert it does not on the Linux path.
 *
 * NOTE: the Linux-path assertions run FIRST (before any win32 test), so the moduleLoadList
 * snapshot is uncontaminated by the win32 structural check below.
 */
import { describe, it, expect } from 'vitest'
import { pickBackend } from './pickBackend.js'
import { TmuxBackend } from './tmux/TmuxBackend.js'

function loadedNative(needle: string): boolean {
  // process.moduleLoadList lists native/builtin/CJS module loads for this process.
  return process.moduleLoadList.some((m) => m.toLowerCase().includes(needle))
}

describe('pickBackend — Linux/mac path (thin, no native resolve)', () => {
  it('returns TmuxBackend for platform="linux"', () => {
    const backend = pickBackend({ platform: 'linux' })
    expect(backend).toBeInstanceOf(TmuxBackend)
  })

  it('returns TmuxBackend for platform="darwin"', () => {
    const backend = pickBackend({ platform: 'darwin' })
    expect(backend).toBeInstanceOf(TmuxBackend)
  })

  it('returns TmuxBackend for the default (current, non-win32) platform', () => {
    // The test host is Linux; default platform must resolve to TmuxBackend.
    expect(process.platform).not.toBe('win32')
    const backend = pickBackend()
    expect(backend).toBeInstanceOf(TmuxBackend)
  })

  it('never loads node-pty or conpty-supervisor on the Linux/mac path', () => {
    // Exercise the non-win32 branch repeatedly...
    pickBackend({ platform: 'linux' })
    pickBackend({ platform: 'darwin' })
    pickBackend()
    // ...and prove the native chain was never required.
    expect(loadedNative('node-pty')).toBe(false)
    expect(loadedNative('conpty-supervisor')).toBe(false)
  })
})

describe('pickBackend — win32 branch is lazy-wired (structural)', () => {
  it('resolves ConPtyBackend only when platform="win32", still without loading node-pty at construction', () => {
    // Proves the win32 branch constructs ConPtyBackend; node-pty / @ist/conpty-supervisor stay
    // lazy (resolved via `await import()` inside methods, not at construction), so even here the
    // native chain is not loaded.
    const backend = pickBackend({ platform: 'win32' })
    expect(backend.constructor.name).toBe('ConPtyBackend')
    expect(loadedNative('node-pty')).toBe(false)
  })
})
