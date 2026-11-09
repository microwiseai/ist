/**
 * Stream H (owner ruling #1) — current-session marker injection.
 *
 * The supervisor stamps IST_SESSION_NAME=<sessionName> into every session's pty env at create,
 * so a process running inside the session can identify its OWN session cross-platform (the
 * ConPTY replacement for tmux `#S`). Proven on Linux via node-pty DI: a capturing pty module
 * records the spawn() env.
 */
import { describe, it, expect } from 'vitest'
import { Supervisor } from './Supervisor.js'
import type { IPty, IPtyForkOptions, IPtyModule } from './pty-types.js'

class FakePty implements IPty {
  readonly pid = 111
  onData(_cb: (data: string) => void): void {}
  onExit(_cb: (e: { exitCode: number; signal?: number }) => void): void {}
  write(_d: string): void {}
  resize(_c: number, _r: number): void {}
  kill(_s?: string): void {}
}

class CapturingModule implements IPtyModule {
  lastOpts?: IPtyForkOptions
  spawn(_file: string, _args: string[] | string, options: IPtyForkOptions): IPty {
    this.lastOpts = options
    return new FakePty()
  }
}

describe('Supervisor current-session marker (IST_SESSION_NAME)', () => {
  it('stamps IST_SESSION_NAME = session name into the pty env at create', () => {
    const mod = new CapturingModule()
    const sup = new Supervisor({ ptyModule: mod, killStrategy: () => {}, platform: 'linux' })
    sup.create('ist--marker', { command: 'bash' })
    expect(mod.lastOpts?.env?.IST_SESSION_NAME).toBe('ist--marker')
  })

  it('is additive: preserves a caller-provided env and adds the marker', () => {
    const mod = new CapturingModule()
    const sup = new Supervisor({ ptyModule: mod, killStrategy: () => {}, platform: 'linux' })
    sup.create('ist--keep', { command: 'bash', env: { FOO: 'bar', PATH: '/x' } })
    expect(mod.lastOpts?.env?.FOO).toBe('bar')
    expect(mod.lastOpts?.env?.PATH).toBe('/x')
    expect(mod.lastOpts?.env?.IST_SESSION_NAME).toBe('ist--keep')
  })
})
