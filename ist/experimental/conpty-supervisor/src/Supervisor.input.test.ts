/**
 * Input path: send(asKeyName) key-name translation + mode awareness, and sendText({bracketed})
 * (tmux `paste-buffer -p` parity: wrap only while the app has DECSET 2004 on, single write).
 */
import { describe, it, expect } from 'vitest'
import { Supervisor } from './Supervisor.js'
import { UnknownKeyNameError } from './keys.js'
import type { IPty, IPtyModule, IPtyForkOptions } from './pty-types.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

class RecordingPty implements IPty {
  readonly pid = 777
  readonly writes: string[] = []
  private dataCb?: (data: string) => void
  onData(cb: (data: string) => void): void {
    this.dataCb = cb
  }
  onExit(_cb: (e: { exitCode: number; signal?: number }) => void): void {}
  write(data: string): void {
    this.writes.push(data)
  }
  resize(): void {}
  kill(): void {}
  emit(data: string): void {
    this.dataCb?.(data)
  }
}
class RecordingPtyModule implements IPtyModule {
  last!: RecordingPty
  spawn(_f: string, _a: string[] | string, _o: IPtyForkOptions): IPty {
    this.last = new RecordingPty()
    return this.last
  }
}

function setup() {
  const mod = new RecordingPtyModule()
  const sup = new Supervisor({ ptyModule: mod, platform: 'linux', defaultShell: 'bash' })
  sup.create('s', { command: 'bash' })
  return { sup, pty: mod.last }
}

/** Emit app output and let @xterm/headless (async parser) consume it. */
async function appOutput(pty: RecordingPty, data: string): Promise<void> {
  pty.emit(data)
  await sleep(30)
}

describe('Supervisor.send asKeyName', () => {
  it('translates tmux key names (Down → CSI B) and appends Enter', () => {
    const { sup, pty } = setup()
    sup.send('s', 'Down', { asKeyName: true })
    sup.send('s', 'Up', { asKeyName: true, enter: true })
    expect(pty.writes).toEqual(['\x1b[B', '\x1b[A\r'])
    sup.shutdown()
  })

  it('throws on an unknown key name and writes NOTHING (no literal passthrough)', () => {
    const { sup, pty } = setup()
    expect(() => sup.send('s', 'Dwon', { asKeyName: true })).toThrow(UnknownKeyNameError)
    expect(pty.writes).toEqual([])
    sup.shutdown()
  })

  it('honours application cursor mode set by the app (DECCKM)', async () => {
    const { sup, pty } = setup()
    await appOutput(pty, '\x1b[?1h')
    sup.send('s', 'Up', { asKeyName: true })
    await appOutput(pty, '\x1b[?1l')
    sup.send('s', 'Up', { asKeyName: true })
    expect(pty.writes).toEqual(['\x1bOA', '\x1b[A'])
    sup.shutdown()
  })

  it('non-keyName send stays a raw literal write (unchanged)', () => {
    const { sup, pty } = setup()
    sup.send('s', 'Down', { enter: true })
    expect(pty.writes).toEqual(['Down\r'])
    sup.shutdown()
  })
})

describe('Supervisor.sendText bracketed', () => {
  const text = 'line1\rline2\rline3'

  it('default (no opts) = raw write, byte-identical to before', async () => {
    const { sup, pty } = setup()
    await appOutput(pty, '\x1b[?2004h')
    sup.sendText('s', text)
    expect(pty.writes).toEqual([text])
    sup.shutdown()
  })

  it('bracketed + app mode ON → ONE write wrapped in ESC[200~ … ESC[201~', async () => {
    const { sup, pty } = setup()
    await appOutput(pty, '\x1b[?2004h')
    sup.sendText('s', text, { bracketed: true })
    expect(pty.writes).toEqual([`\x1b[200~${text}\x1b[201~`])
    sup.shutdown()
  })

  it('bracketed + app mode OFF → plain write (tmux -p only brackets when the app asked)', async () => {
    const { sup, pty } = setup()
    sup.sendText('s', text, { bracketed: true })
    await appOutput(pty, '\x1b[?2004h')
    await appOutput(pty, '\x1b[?2004l')
    sup.sendText('s', text, { bracketed: true })
    expect(pty.writes).toEqual([text, text])
    sup.shutdown()
  })
})
