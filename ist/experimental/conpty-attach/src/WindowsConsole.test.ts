/**
 * WindowsConsole raw-mode behavior (F2 fail-loud guard + hardening).
 *
 * Uses fake stdin streams (no real TTY) to assert:
 *  - a TTY stdin where raw sticks → setRawMode(true) called, isRaw verified, NO warning;
 *  - a TTY stdin where setRawMode is accepted-but-ineffective (isRaw stays false) → loud ERROR
 *    (the F2 "screen paints but input dead" trigger surfaces, never a silent degrade);
 *  - a non-TTY stdin → NO silent no-op: a visible warning (the F2 dead-input guard);
 *  - restore() only drops raw mode we ourselves enabled;
 *  - inputState()/consoleInputState() report the exact decision signals for attach-doctor.
 */
import { describe, it, expect } from 'vitest'
import { WindowsConsole, consoleInputState } from './WindowsConsole.js'

/**
 * @param rawSticks whether `setRawMode(true)` actually flips `isRaw` (real Node behavior). Set false
 *   to model a terminal/launcher that accepts the call but never engages VT input.
 */
function makeStdin(opts: {
  isTTY: boolean
  hasSetRawMode?: boolean
  isRaw?: boolean
  rawSticks?: boolean
}) {
  const calls: boolean[] = []
  const stdin: Record<string, unknown> = {
    isTTY: opts.isTTY,
    isRaw: opts.isRaw ?? false,
    resume: () => {},
    pause: () => {},
  }
  if (opts.hasSetRawMode ?? true) {
    stdin.setRawMode = (m: boolean) => {
      calls.push(m)
      if (opts.rawSticks ?? true) stdin.isRaw = m // real Node flips stdin.isRaw synchronously
    }
  }
  return { stdin: stdin as never, calls }
}

describe('WindowsConsole.enterRaw', () => {
  it('TTY stdin (raw sticks): enables raw mode, verifies isRaw, no warning', () => {
    const { stdin, calls } = makeStdin({ isTTY: true })
    const logs: string[] = []
    const wc = new WindowsConsole({ stdin, stdout: {} as never, log: (m) => logs.push(m) })
    wc.enterRaw()
    expect(calls).toEqual([true])
    expect(logs).toHaveLength(0)
    expect(wc.inputState().isRaw).toBe(true)
  })

  it('TTY stdin but raw does NOT stick (accepted-but-ineffective): loud ERROR, no silent degrade', () => {
    const { stdin, calls } = makeStdin({ isTTY: true, rawSticks: false })
    const logs: string[] = []
    const wc = new WindowsConsole({ stdin, stdout: {} as never, log: (m) => logs.push(m) })
    wc.enterRaw()
    expect(calls).toEqual([true]) // we DID call setRawMode(true)
    expect(logs).toHaveLength(1) // ...but it didn't engage → one loud message
    expect(logs[0]).toContain('did NOT engage')
    expect(logs[0]).toContain('isRaw')
    expect(logs[0]).toContain('isTTY=true') // stateLine diagnostic present
  })

  it('non-TTY stdin: does NOT silently no-op — warns that input may not reach the session', () => {
    const { stdin, calls } = makeStdin({ isTTY: false })
    const logs: string[] = []
    const wc = new WindowsConsole({ stdin, stdout: {} as never, log: (m) => logs.push(m) })
    wc.enterRaw()
    expect(calls).toEqual([]) // setRawMode not called (can't)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('raw/VT input')
    expect(logs[0]).toContain('keystrokes may not reach the session')
    expect(logs[0]).toContain('isTTY=false') // stateLine diagnostic present
  })

  it('missing setRawMode (non-Windows/degraded): warns rather than throwing', () => {
    const { stdin, calls } = makeStdin({ isTTY: true, hasSetRawMode: false })
    const logs: string[] = []
    const wc = new WindowsConsole({ stdin, stdout: {} as never, log: (m) => logs.push(m) })
    expect(() => wc.enterRaw()).not.toThrow()
    expect(calls).toEqual([])
    expect(logs).toHaveLength(1)
  })

  it('restore(): drops raw mode only if we enabled it (not if caller was already raw)', () => {
    // caller already raw → restore must NOT force it back off
    const already = makeStdin({ isTTY: true, isRaw: true })
    const wc1 = new WindowsConsole({ stdin: already.stdin, stdout: {} as never, log: () => {} })
    wc1.enterRaw()
    already.calls.length = 0
    wc1.restore()
    expect(already.calls).toEqual([]) // did not setRawMode(false)

    // we enabled raw → restore turns it back off
    const ours = makeStdin({ isTTY: true, isRaw: false })
    const wc2 = new WindowsConsole({ stdin: ours.stdin, stdout: {} as never, log: () => {} })
    wc2.enterRaw()
    ours.calls.length = 0
    wc2.restore()
    expect(ours.calls).toEqual([false])
  })
})

describe('consoleInputState (attach-doctor probe)', () => {
  it('reports isTTY / hasSetRawMode / isRaw without mutating the stream', () => {
    const { stdin, calls } = makeStdin({ isTTY: true, isRaw: false })
    const s = consoleInputState(stdin)
    expect(s).toEqual({ isTTY: true, hasSetRawMode: true, isRaw: false })
    expect(calls).toEqual([]) // pure probe — never calls setRawMode
  })

  it('reports a degraded (non-TTY, no setRawMode) stream', () => {
    const { stdin } = makeStdin({ isTTY: false, hasSetRawMode: false })
    expect(consoleInputState(stdin)).toEqual({ isTTY: false, hasSetRawMode: false, isRaw: false })
  })
})
