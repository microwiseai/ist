/**
 * F1 (NOTE-win32-live-findings): the ConPTY supervisor sets the Windows Terminal tab title to the
 * session name via an OSC-0 escape on the OUTPUT stream (the bytes a terminal-facing consumer —
 * attach bridge → stdout → WT — relays). It MUST NOT go to pty input (the child would receive it as
 * keystrokes and the tab would never change — the "still shows node" symptom).
 *
 * Verified on Linux via node-pty DI: asserts the title `ESC ] 0 ; <name> BEL` is delivered to a
 * SUBSCRIBER (output stream), pushed to attached subscribers on rename, and NEVER written to the
 * pty (input). Deterministic (no real pty / echo dependency).
 */
import { describe, it, expect } from 'vitest'
import { Supervisor } from './Supervisor.js'
import type { IPty, IPtyModule, IPtyForkOptions } from './pty-types.js'

class FakePty implements IPty {
  readonly pid = 4242
  readonly writes: string[] = []
  private readonly exitCbs: ((e: { exitCode: number }) => void)[] = []
  onData(_cb: (data: string) => void): void {
    /* no output needed for this test */
  }
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): void {
    this.exitCbs.push(cb)
  }
  write(data: string): void {
    this.writes.push(data)
  }
  resize(_cols: number, _rows: number): void {}
  kill(_signal?: string): void {
    for (const cb of this.exitCbs) cb({ exitCode: 0 })
  }
  /** All bytes written to the pty, concatenated. */
  written(): string {
    return this.writes.join('')
  }
}

class FakePtyModule implements IPtyModule {
  last?: FakePty
  spawn(_file: string, _args: string[] | string, _options: IPtyForkOptions): IPty {
    const pty = new FakePty()
    this.last = pty
    return pty
  }
}

describe('Supervisor OSC session title (F1, output stream, DI)', () => {
  it('delivers the OSC title `ESC ]0;<name> BEL` to a subscriber, NOT to pty input', () => {
    const mod = new FakePtyModule()
    const sup = new Supervisor({ ptyModule: mod, platform: 'linux', defaultShell: 'bash' })
    sup.create('ist--title', { command: 'bash' })
    const chunks: string[] = []
    sup.subscribe('ist--title', (c) => chunks.push(c))
    // title rides the OUTPUT stream (what a terminal-facing consumer relays → WT tab)
    expect(chunks.join('')).toContain('\x1b]0;ist--title\x07')
    // and is NEVER written to the pty (input) — the old, wrong path
    expect(mod.last!.written()).not.toContain('\x1b]0;')
  })

  it('each subscriber gets the title as its first chunk', () => {
    const mod = new FakePtyModule()
    const sup = new Supervisor({ ptyModule: mod, platform: 'linux', defaultShell: 'bash' })
    sup.create('ist--multi', { command: 'bash' })
    const a: string[] = []
    const b: string[] = []
    sup.subscribe('ist--multi', (c) => a.push(c))
    sup.subscribe('ist--multi', (c) => b.push(c))
    expect(a[0]).toBe('\x1b]0;ist--multi\x07')
    expect(b[0]).toBe('\x1b]0;ist--multi\x07')
  })

  it('rename pushes the NEW OSC title down the output stream to attached subscribers', () => {
    const mod = new FakePtyModule()
    const sup = new Supervisor({ ptyModule: mod, platform: 'linux', defaultShell: 'bash' })
    sup.create('ist--old', { command: 'bash' })
    const chunks: string[] = []
    sup.subscribe('ist--old', (c) => chunks.push(c))
    chunks.length = 0 // drop the subscribe-time title so we assert the rename specifically
    sup.rename('ist--old', 'ist--new')
    expect(chunks.join('')).toContain('\x1b]0;ist--new\x07')
    expect(chunks.join('')).not.toContain('\x1b]0;ist--old\x07')
    expect(mod.last!.written()).not.toContain('\x1b]0;') // still nothing on pty input
  })

  it('rename to the same name pushes no title (early return)', () => {
    const mod = new FakePtyModule()
    const sup = new Supervisor({ ptyModule: mod, platform: 'linux', defaultShell: 'bash' })
    sup.create('ist--same', { command: 'bash' })
    const chunks: string[] = []
    sup.subscribe('ist--same', (c) => chunks.push(c))
    chunks.length = 0
    sup.rename('ist--same', 'ist--same')
    expect(chunks.join('')).toBe('')
  })

  it('create title: subscribers get the caller-formatted title verbatim, not the name', () => {
    const mod = new FakePtyModule()
    const sup = new Supervisor({ ptyModule: mod, platform: 'linux', defaultShell: 'bash' })
    sup.create('ist--badge', { command: 'bash', title: '✽ badge' })
    const chunks: string[] = []
    sup.subscribe('ist--badge', (c) => chunks.push(c))
    expect(chunks[0]).toBe('\x1b]0;✽ badge\x07')
    expect(mod.last!.written()).not.toContain('\x1b]0;')
  })

  it('create title: control chars are stripped; empty title falls back to the name', () => {
    const mod = new FakePtyModule()
    const sup = new Supervisor({ ptyModule: mod, platform: 'linux', defaultShell: 'bash' })
    sup.create('ist--a', { command: 'bash', title: 'x\x07\x1b]0;y' })
    sup.create('ist--b', { command: 'bash', title: '' })
    const a: string[] = []
    const b: string[] = []
    sup.subscribe('ist--a', (c) => a.push(c))
    sup.subscribe('ist--b', (c) => b.push(c))
    expect(a[0]).toBe('\x1b]0;x]0;y\x07')
    expect(b[0]).toBe('\x1b]0;ist--b\x07')
  })

  it('rename with a title pushes it; rename without one falls back to the new name', () => {
    const mod = new FakePtyModule()
    const sup = new Supervisor({ ptyModule: mod, platform: 'linux', defaultShell: 'bash' })
    sup.create('ist--o', { command: 'bash', title: '⬢ o' })
    const chunks: string[] = []
    sup.subscribe('ist--o', (c) => chunks.push(c))
    chunks.length = 0
    sup.rename('ist--o', 'ist--n', undefined, '⬢ n')
    expect(chunks.join('')).toBe('\x1b]0;⬢ n\x07')
    chunks.length = 0
    sup.rename('ist--n', 'ist--m')
    expect(chunks.join('')).toBe('\x1b]0;ist--m\x07')
  })

  it('same-name rename with a title updates only the title (pushed)', () => {
    const mod = new FakePtyModule()
    const sup = new Supervisor({ ptyModule: mod, platform: 'linux', defaultShell: 'bash' })
    sup.create('ist--s', { command: 'bash' })
    const chunks: string[] = []
    sup.subscribe('ist--s', (c) => chunks.push(c))
    chunks.length = 0
    sup.rename('ist--s', 'ist--s', undefined, '✽ s')
    expect(chunks.join('')).toBe('\x1b]0;✽ s\x07')
    expect(sup.has('ist--s')).toBe(true)
  })
})
