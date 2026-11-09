/**
 * F2 — server-side log tee coverage. Two artifacts, Linux-parity (PipePaneProcessor):
 *   - plain `.txt`  : rendered transcript, bounded by the emulator scrollback (consumer-facing;
 *                     format unchanged — PatternCollector reads clean text).
 *   - raw `.raw`    : full-history raw append (the archive the bounded `.txt` render cannot hold).
 *
 * Uses a controllable FakePty (deterministic emit/exit, no real pty) so we can drive exact
 * output volumes, byte boundaries, and rename ordering. All raw writes are synchronous (writeSync),
 * so files are complete on disk the instant emit()/exit() returns — no timing sleeps needed.
 */
import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Supervisor } from './Supervisor.js'
import type { IPty, IPtyModule, IPtyForkOptions } from './pty-types.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn: () => boolean, timeout = 4000): Promise<void> {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timeout')
    await sleep(25)
  }
}

class FakePty implements IPty {
  readonly pid = 4242
  private dataCb?: (data: string) => void
  private readonly exitCbs: ((e: { exitCode: number }) => void)[] = []
  onData(cb: (data: string) => void): void {
    this.dataCb = cb
  }
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): void {
    this.exitCbs.push(cb)
  }
  write(_data: string): void {}
  resize(_cols: number, _rows: number): void {}
  kill(_signal?: string): void {
    this.exit(0)
  }
  /** Test hook: push output through the supervisor's onData handler (screen + tee). */
  emit(data: string): void {
    this.dataCb?.(data)
  }
  /** Test hook: simulate pty exit (final flush + raw fd close). */
  exit(code: number): void {
    for (const cb of this.exitCbs.splice(0)) cb({ exitCode: code })
  }
}

class FakePtyModule implements IPtyModule {
  last?: FakePty
  spawn(_file: string, _args: string[] | string, _o: IPtyForkOptions): IPty {
    const pty = new FakePty()
    this.last = pty
    return pty
  }
}

const rawMarks = (content: string) => (content.match(/MARK\d{6}/g) ?? []).length

describe('F2 raw-companion log (full-history append, Linux RAW_FILE parity)', () => {
  let dir: string
  afterEach(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  })

  it('appends ALL raw output to .raw beyond the 2000-line scrollback the plain .txt keeps', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ist-rawlog-'))
    const logFile = path.join(dir, 'sess.txt')
    const rawFile = path.join(dir, 'sess.raw')
    const mod = new FakePtyModule()
    const sup = new Supervisor({ ptyModule: mod, platform: 'linux', defaultShell: 'bash' })

    sup.create('ist--raw', { command: 'bash', logFile })
    const N = 3000 // > SCREEN_SCROLLBACK_LINES (2000): forces history off the emulator buffer
    for (let i = 1; i <= N; i++) mod.last!.emit(`MARK${String(i).padStart(6, '0')}\r\n`)
    // @xterm/headless parses writes asynchronously — wait until the last line is rendered before
    // the plain-transcript assertions (the raw fd is synchronous, so .raw is already complete).
    await waitFor(() => sup.capture('ist--raw').content.includes('MARK003000'))
    mod.last!.exit(0) // final .txt flush + close raw fd

    const raw = fs.readFileSync(rawFile, 'utf8')
    const txt = fs.readFileSync(logFile, 'utf8')

    // RAW: full history preserved (first + last line present, count >= N).
    expect(raw).toContain('MARK000001')
    expect(raw).toContain('MARK003000')
    expect(rawMarks(raw)).toBeGreaterThanOrEqual(N)

    // TXT: bounded by emulator scrollback — earliest lines trimmed, latest present.
    expect(txt).not.toContain('MARK000001')
    expect(txt).toContain('MARK003000')
    expect(rawMarks(txt)).toBeLessThan(N) // strictly less → truncation lives only in the plain view
    // And the raw archive holds strictly more history than the consumer-facing txt.
    expect(rawMarks(raw)).toBeGreaterThan(rawMarks(txt))

    sup.shutdown()
  })

  it('truncate-and-continue at the raw byte cap (Linux 50MB behavior, injected small bound)', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ist-rawcap-'))
    const logFile = path.join(dir, 'cap.txt')
    const rawFile = path.join(dir, 'cap.raw')
    const mod = new FakePtyModule()
    const sup = new Supervisor({
      ptyModule: mod,
      platform: 'linux',
      defaultShell: 'bash',
      rawLogMaxBytes: 100, // tiny cap so a couple of chunks cross the boundary
    })

    sup.create('ist--cap', { command: 'bash', logFile })
    mod.last!.emit('A'.repeat(80)) // 80 <= 100 → appended
    expect(fs.readFileSync(rawFile, 'utf8')).toBe('A'.repeat(80))

    mod.last!.emit('B'.repeat(80)) // 80 + 80 = 160 > 100 → truncate to empty, then write B*80
    let raw = fs.readFileSync(rawFile, 'utf8')
    expect(raw).toBe('B'.repeat(80)) // old 'A' history dropped, new content kept
    expect(raw).not.toContain('A')

    mod.last!.emit('C'.repeat(80)) // crosses again → truncate + continue (proves it keeps going)
    raw = fs.readFileSync(rawFile, 'utf8')
    expect(raw).toBe('C'.repeat(80))

    sup.shutdown()
  })

  it('rename (F2-b): copies old .raw → new .raw then appends, preserving full history', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ist-rawrn-'))
    const oldDir = fs.mkdtempSync(path.join(dir, 'old-'))
    const newDir = fs.mkdtempSync(path.join(dir, 'new-'))
    const oldLog = path.join(oldDir, 's.txt')
    const newLog = path.join(newDir, 's2.txt')
    const newRaw = path.join(newDir, 's2.raw')
    const mod = new FakePtyModule()
    const sup = new Supervisor({ ptyModule: mod, platform: 'linux', defaultShell: 'bash' })

    sup.create('s', { command: 'bash', logFile: oldLog })
    mod.last!.emit('OLDHIST_LINE\r\n')
    sup.rename('s', 's2', newLog) // close old fd → copyFileSync(old.raw→new.raw) → reopen append
    mod.last!.emit('NEWHIST_LINE\r\n')
    mod.last!.exit(0)

    const raw = fs.readFileSync(newRaw, 'utf8')
    expect(raw).toContain('OLDHIST_LINE') // history carried across rename
    expect(raw).toContain('NEWHIST_LINE') // and appending continued at the new path

    sup.shutdown()
  })

  it('rename (F2-b): best-effort when the old .raw already moved — appends fresh, no throw', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ist-rawrn2-'))
    const oldDir = fs.mkdtempSync(path.join(dir, 'old-'))
    const newDir = fs.mkdtempSync(path.join(dir, 'new-'))
    const oldLog = path.join(oldDir, 's.txt')
    const oldRaw = path.join(oldDir, 's.raw')
    const newLog = path.join(newDir, 's2.txt')
    const newRaw = path.join(newDir, 's2.raw')
    const mod = new FakePtyModule()
    const sup = new Supervisor({ ptyModule: mod, platform: 'linux', defaultShell: 'bash' })

    sup.create('s', { command: 'bash', logFile: oldLog })
    mod.last!.emit('OLD_GONE\r\n')
    // Simulate the consumer having already moved the dir: the old .raw is no longer where we left it.
    fs.rmSync(oldRaw, { force: true })

    expect(() => sup.rename('s', 's2', newLog)).not.toThrow()
    mod.last!.emit('AFTER_MOVE\r\n')
    mod.last!.exit(0)

    const raw = fs.readFileSync(newRaw, 'utf8')
    expect(raw).toContain('AFTER_MOVE') // appending resumed at the new path
    expect(raw).not.toContain('OLD_GONE') // copy skipped (source gone) — best-effort, no crash

    sup.shutdown()
  })
})
