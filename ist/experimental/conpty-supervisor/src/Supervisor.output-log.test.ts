/**
 * Runtime output logs (tmux pipe-pane equivalent): startLog/stopLog on a LIVE session.
 * 'raw' appends pty bytes; 'rendered' = the create-time logFile behaviour retargeted.
 */
import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Supervisor } from './Supervisor.js'
import type { IPty, IPtyModule, IPtyForkOptions } from './pty-types.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

class FakePty implements IPty {
  readonly pid = 4343
  private dataCb?: (data: string) => void
  onData(cb: (data: string) => void): void {
    this.dataCb = cb
  }
  onExit(): void {}
  write(): void {}
  resize(): void {}
  kill(): void {}
  emit(data: string): void {
    this.dataCb?.(data)
  }
}
class FakePtyModule implements IPtyModule {
  last!: FakePty
  spawn(_f: string, _a: string[] | string, _o: IPtyForkOptions): IPty {
    this.last = new FakePty()
    return this.last
  }
}

describe('Supervisor.startLog / stopLog', () => {
  let dir: string
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  function setup() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ist-outlog-'))
    const mod = new FakePtyModule()
    const sup = new Supervisor({ ptyModule: mod, platform: 'linux', defaultShell: 'bash' })
    sup.create('s', { command: 'bash' })
    return { sup, pty: mod.last }
  }

  it("raw: appends only output produced while started (pipe-pane 'cat >> file')", () => {
    const { sup, pty } = setup()
    const f = path.join(dir, 'out.raw')
    pty.emit('before\r\n')
    sup.startLog('s', f, 'raw')
    pty.emit('\x1b[32mgreen\x1b[0m\r\n')
    pty.emit('two\r\n')
    sup.stopLog('s', 'raw')
    pty.emit('after\r\n')
    expect(fs.readFileSync(f, 'utf8')).toBe('\x1b[32mgreen\x1b[0m\r\ntwo\r\n') // raw bytes, ANSI kept
    sup.shutdown()
  })

  it('raw: restart appends (O_APPEND), default format is raw', () => {
    const { sup, pty } = setup()
    const f = path.join(dir, 'out.raw')
    sup.startLog('s', f)
    pty.emit('A')
    sup.stopLog('s')
    sup.startLog('s', f)
    pty.emit('B')
    sup.stopLog('s')
    expect(fs.readFileSync(f, 'utf8')).toBe('AB')
    sup.shutdown()
  })

  it('rendered: plain transcript + .raw companion; stop does a final flush and detaches', async () => {
    const { sup, pty } = setup()
    const f = path.join(dir, 'out.txt')
    sup.startLog('s', f, 'rendered')
    pty.emit('hello rendered\r\n')
    await sleep(120) // parse + 50ms debounce
    expect(fs.readFileSync(f, 'utf8')).toContain('hello rendered')
    expect(fs.readFileSync(path.join(dir, 'out.raw'), 'utf8')).toContain('hello rendered')
    sup.stopLog('s', 'rendered')
    pty.emit('not logged\r\n')
    await sleep(120)
    expect(fs.readFileSync(f, 'utf8')).not.toContain('not logged')
    sup.shutdown()
  })

  it('unknown session → SessionNotFoundError', () => {
    const { sup } = setup()
    expect(() => sup.startLog('nope', path.join(dir, 'x'))).toThrow(/session not found/)
    sup.shutdown()
  })
})
