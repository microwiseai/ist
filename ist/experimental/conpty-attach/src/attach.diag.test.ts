/**
 * F2 live-diagnostic (IST_ATTACH_DIAG) — asserts the env-gated capture the winbox run relies on:
 *  - console input-state line (isTTY/setRawMode/isRaw) emitted at attach start,
 *  - forwarded-byte counter on each keystroke,
 *  - settle summary with the forwarded total,
 *  - and that with the flag OFF, NONE of it is emitted (default no-op, D2 non-destructive).
 * Uses fakes (no real console) — the diag lines are captured via the injected `log`.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { ConsoleAttachBridge } from './ConsoleAttachBridge.js'
import type { AttachClient, ConsoleController } from './types.js'

class FakeConsole implements ConsoleController {
  enterRaw() {}
  restore() {}
  size() {
    return { cols: 80, rows: 24 }
  }
  onResize() {
    return () => {}
  }
  inputState() {
    return { isTTY: true, hasSetRawMode: true, isRaw: true }
  }
}

function fakeClient(sent: string[]): AttachClient {
  return {
    async has() {
      return true
    },
    async capture() {
      return { content: '', ansi: '' }
    },
    async subscribe() {
      /* resolves; no output needed */
    },
    async sendText(_n: string, t: string) {
      sent.push(t)
    },
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('ConsoleAttachBridge F2 diagnostic (IST_ATTACH_DIAG)', () => {
  afterEach(() => {
    delete process.env.IST_ATTACH_DIAG
  })

  it('flag ON: emits console inputState, forwarded counter, and settle summary', async () => {
    process.env.IST_ATTACH_DIAG = '1'
    const logs: string[] = []
    const sent: string[] = []
    const stdin = new EventEmitter()
    const bridge = new ConsoleAttachBridge({
      client: fakeClient(sent),
      name: 'ist--diag',
      stdin: stdin as never,
      stdout: { write() {} },
      console: new FakeConsole(),
      log: (m) => logs.push(m),
    })
    const run = bridge.run()
    await sleep(60)

    stdin.emit('data', Buffer.from('hi', 'utf8'))
    await sleep(20)
    stdin.emit('data', Buffer.from([0x1d])) // detach → settle
    const reason = await run

    expect(reason).toBe('detach')
    const joined = logs.join('\n')
    expect(joined).toContain('attach start name=ist--diag')
    expect(joined).toContain('console inputState isTTY=true setRawMode=true isRaw=true')
    expect(joined).toContain('forward stdin→pty total=2') // "hi" = 2 bytes
    expect(joined).toContain('settle reason=detach forwardedBytesTotal=2')
    expect(sent).toContain('hi')
  })

  it('flag OFF (default): emits NO diagnostic lines', async () => {
    const logs: string[] = []
    const sent: string[] = []
    const stdin = new EventEmitter()
    const bridge = new ConsoleAttachBridge({
      client: fakeClient(sent),
      name: 'ist--nodiag',
      stdin: stdin as never,
      stdout: { write() {} },
      console: new FakeConsole(),
      log: (m) => logs.push(m),
    })
    const run = bridge.run()
    await sleep(60)
    stdin.emit('data', Buffer.from('hi', 'utf8'))
    await sleep(20)
    stdin.emit('data', Buffer.from([0x1d]))
    await run

    const joined = logs.join('\n')
    expect(joined).not.toContain('attach start')
    expect(joined).not.toContain('forward stdin→pty')
    expect(joined).not.toContain('settle reason=')
    expect(sent).toContain('hi') // input still forwarded normally (diag is purely observational)
  })
})
