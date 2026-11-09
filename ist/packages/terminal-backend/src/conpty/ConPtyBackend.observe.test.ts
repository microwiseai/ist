/**
 * ConPtyBackend 0.4.0-beta.1 observation surfaces against the REGISTRY @ist/conpty-supervisor
 * (real linux pty): getSessionInfo · capture joinWrapped / ansi+lines · output logs · watch modes,
 * and — in DAEMON mode over a real PipeServer — that watch().stop() releases the server-side
 * subscription (the pre-fix leak).
 */
import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ConPtyBackend } from './ConPtyBackend.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Deterministic, fast shell: the user's rc (e.g. conda init) can take seconds to start. */
const NORC = ['--norc', '--noprofile']
async function waitFor(fn: () => boolean | Promise<boolean>, timeout = 15000): Promise<void> {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error('waitFor timeout')
    await sleep(40)
  }
}

describe('ConPtyBackend observation (direct mode, real pty)', () => {
  let b: ConPtyBackend
  let dir: string
  afterEach(async () => {
    await b?.dispose()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('getSessionInfo: meta createdAt/pid, currentCommand explicit null; missing → null', async () => {
    b = new ConPtyBackend({ mode: 'direct' })
    const before = Date.now()
    const created = await b.createSession('si', { command: 'bash', args: NORC })
    const info = await b.getSessionInfo!({ session: 'si' })
    expect(info).toEqual({ name: 'ist--si', createdAt: expect.any(String), pid: created.pid, currentCommand: null })
    expect(Date.parse(info!.createdAt!)).toBeGreaterThanOrEqual(before - 5)
    expect(await b.getSessionInfo!({ session: 'nope' })).toBeNull()
    expect(b.supportsFeature('session-info')).toBe(true)
  })

  it('capture joinWrapped joins soft wraps (default unchanged); ansi honours lines', async () => {
    b = new ConPtyBackend({ mode: 'direct' })
    await b.createSession('cj', { command: 'bash', args: NORC, cols: 40, rows: 10 })
    const long = 'P'.repeat(30) + 'Q'.repeat(30)
    // Build `long` in the shell so the echoed COMMAND line never contains it (only the output does).
    await b.sendKeys(
      { session: 'cj' },
      `for i in $(seq 1 30); do echo HIST$i; done; echo $(printf '%*s' 30 '' | tr ' ' P)$(printf '%*s' 30 '' | tr ' ' Q)`,
      { enter: true },
    )
    await waitFor(async () => {
      const c = (await b.capture({ session: 'cj' }, { lines: 100, joinWrapped: true })).content
      return c.includes('HIST30') && c.includes(long)
    })
    expect((await b.capture({ session: 'cj' })).content).not.toContain(long)
    // supervisor 0.5: ansi = tmux `capture-pane -e` — viewport by default, `lines` adds history,
    // one line per screen row, and stripping SGR gives the plain content.
    const view = await b.capture({ session: 'cj' }, { ansi: true })
    const full = await b.capture({ session: 'cj' }, { ansi: true, lines: 100 })
    const limited = await b.capture({ session: 'cj' }, { ansi: true, lines: 2 })
    const hist1 = /HIST1(?!\d)/ // HIST1 but not HIST10..19
    expect(full.ansi).toMatch(hist1)
    expect(view.ansi).not.toMatch(hist1)
    expect(limited.ansi).not.toMatch(hist1)
    expect(limited.ansi!.length).toBeLessThan(full.ansi!.length)
    expect(view.ansi!.replace(/\x1b\[[0-9;]*m/g, '')).toBe(view.content)
    expect(view.ansi).not.toMatch(/\x1b\[\d*C/)
  })

  it('startOutputLog raw / rendered + stopOutputLog', async () => {
    b = new ConPtyBackend({ mode: 'direct' })
    dir = mkdtempSync(join(tmpdir(), 'ist-cpol-'))
    await b.createSession('ol', { command: 'bash', args: NORC })
    const raw = join(dir, 'tap.raw')
    const txt = join(dir, 'view.txt')
    await b.startOutputLog!({ session: 'ol' }, raw) // default 'raw'
    await b.startOutputLog!({ session: 'ol' }, txt, { format: 'rendered' })
    await b.sendKeys({ session: 'ol' }, 'echo LOGGED_LINE', { enter: true })
    await waitFor(() => existsSync(txt) && readFileSync(txt, 'utf8').includes('LOGGED_LINE'))
    expect(readFileSync(raw, 'utf8')).toContain('LOGGED_LINE')
    await b.stopOutputLog!({ session: 'ol' }) // both
    await b.sendKeys({ session: 'ol' }, 'echo NOT_LOGGED', { enter: true })
    await waitFor(async () => (await b.capture({ session: 'ol' })).content.includes('NOT_LOGGED'))
    await sleep(120)
    expect(readFileSync(raw, 'utf8')).not.toContain('NOT_LOGGED')
    expect(readFileSync(txt, 'utf8')).not.toContain('NOT_LOGGED')
  })

  it("watch mode 'screen' emits full screens; 'raw' (and omitted) emit raw chunks", async () => {
    b = new ConPtyBackend({ mode: 'direct' })
    await b.createSession('wm', { command: 'bash', args: NORC })
    const screens: string[] = []
    let raw = ''
    const hs = b.watch({ session: 'wm' }, (c) => screens.push(c), { mode: 'screen', intervalMs: 50 })
    const hr = b.watch({ session: 'wm' }, (c) => (raw += c), { mode: 'raw' })
    await sleep(150)
    await b.sendKeys({ session: 'wm' }, 'printf "\\033[1mBOLDWATCH\\033[0m\\n"', { enter: true })
    await waitFor(() => screens.some((s) => s.includes('BOLDWATCH')) && raw.includes('\x1b[1mBOLDWATCH'))
    hs.stop()
    hr.stop()
    expect(screens.at(-1)).not.toContain('\x1b[1m') // screen mode = rendered text
    expect(raw).toContain('\x1b[1mBOLDWATCH') // raw mode = VT bytes
  })
})

describe('ConPtyBackend daemon mode — watch().stop() releases the server subscription', () => {
  it('stop() → supervisor subscriber count returns to baseline (also when stop races subscribe)', async () => {
    const sup = (await import('@ist/conpty-supervisor')) as unknown as {
      Supervisor: new (o: Record<string, unknown>) => { create(n: string, o: Record<string, unknown>): unknown; subscriberCount(n: string): number; shutdown(): void }
      PipeServer: new (o: { path: string; supervisor: unknown }) => { listen(): Promise<void>; close(): Promise<void>; path: string }
    }
    const engine = new sup.Supervisor({ platform: 'linux', defaultShell: 'bash' })
    const pipe = join(tmpdir(), `ist-tb-leak-${process.pid}-${Math.random().toString(36).slice(2)}.sock`)
    const server = new sup.PipeServer({ path: pipe, supervisor: engine })
    await server.listen()
    const b = new ConPtyBackend({ mode: 'daemon', pipePath: pipe, autoStartDaemon: false, prefix: '' })
    try {
      engine.create('leak', { command: 'bash', args: NORC })
      const base = engine.subscriberCount('leak')

      const h = b.watch({ session: 'leak' }, () => {}, { mode: 'raw' })
      await waitFor(() => engine.subscriberCount('leak') === base + 2) // sink + exit cb
      h.stop()
      await waitFor(() => engine.subscriberCount('leak') === base)

      // stop() immediately (before the subscribe round-trip completes) must not leak either
      const h2 = b.watch({ session: 'leak' }, () => {})
      h2.stop()
      await sleep(300)
      expect(engine.subscriberCount('leak')).toBe(base)
    } finally {
      await b.dispose()
      await server.close()
      engine.shutdown()
    }
  })
})
