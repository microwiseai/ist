/**
 * v0.5.0-beta.2: the screen is judged twice — dim dropped (stripDim) and dim
 * kept (stripAnsi) — and either dialog verdict wins (fail closed). A
 * disagreement leaves one line in ~/.ist/logs/messenger-status/<UTC day>.jsonl.
 *
 * Every test here runs with HOME pointed at a fresh temp dir.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@ist/detector-client', () => ({
  DetectionClient: vi.fn().mockImplementation(() => ({
    getStatus: vi.fn(),
    getAllStatuses: () => new Map(),
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn(),
    isConnected: true,
  })),
}))

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import { detectDialog, detectDialogScreen, stripAnsi, stripDim } from './screen'
import { dimDisagreeLogDir } from './eventlog'
import { isSessionWaiting } from './waiting'
import { DIALOG_PATTERNS } from './patterns'

const FIX = join(__dirname, '__fixtures__')
const read = (p: string) => readFileSync(join(FIX, p), 'utf-8')
const ESC_RE = /\x1b\[[0-9;:?]*[A-Za-z@`~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const stripAll = (s: string) => s.replace(ESC_RE, '')

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ist-msg-status-dim-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('IST_MESSENGER_EVENTLOG', '1')
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

const logLines = (): any[] => {
  const dir = dimDisagreeLogDir()
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((f) =>
    readFileSync(join(dir, f), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  )
}

it('the log lives under the temp HOME, never the real ~/.ist', () => {
  expect(homedir()).toBe(home)
  expect(dimDisagreeLogDir()).toBe(join(home, '.ist', 'logs', 'messenger-status'))
})

describe('stripAnsi', () => {
  it('removes escapes, keeps dim text; same as removing every escape', () => {
    const raw = '\x1b[38;5;246m❯\x1b[39m 1\x1b[2m. Yes, and more\x1b[0m\nnext \x1b[1mbold\x1b[22m'
    expect(stripAnsi(raw)).toBe('❯ 1. Yes, and more\nnext bold')
    for (const f of ['ansi-2.1.156/waiting-permission-multiopt.ansi.txt', '2026-10-30/ghost-general-mgr.ansi.txt']) {
      expect(stripAnsi(read(f))).toBe(stripAll(read(f)))
    }
  })
})

describe('agreement: result is exactly the stripDim verdict, no log', () => {
  const files = [
    ...readdirSync(join(FIX, '2026-10-30')).map((f) => `2026-10-30/${f}`),
    ...readdirSync(join(FIX, 'ansi-2.1.156'))
      .filter((f) => f.endsWith('.txt'))
      .map((f) => `ansi-2.1.156/${f}`),
    'claude-bash-dialog.txt',
    'claude-idle-after-dialog.txt',
  ]
  for (const f of files) {
    it(f, () => {
      const raw = read(f)
      expect(JSON.stringify(detectDialogScreen(raw, { session: 's' }))).toBe(
        JSON.stringify(detectDialog(stripDim(raw)))
      )
      expect(logLines()).toEqual([])
    })
  }

  it('plain text (no escapes) gives the detectDialog verdict', () => {
    const t = read('claude-bash-dialog.txt')
    expect(detectDialogScreen(t)).toEqual(detectDialog(t))
  })
})

describe('ghost text (dim suggestion in the input box), real 2026-10-30 captures', () => {
  for (const f of readdirSync(join(FIX, '2026-10-30')).filter((f) => f.startsWith('ghost-'))) {
    it(`${f}: both verdicts are no dialog, no log`, () => {
      const raw = read(`2026-10-30/${f}`)
      expect(raw).toContain('\x1b[2m')
      expect(detectDialog(stripDim(raw))).toEqual({ dialog: false, inputBox: true })
      expect(detectDialog(stripAnsi(raw)).dialog).toBe(false)
      expect(detectDialogScreen(raw, { session: 'g' })).toEqual({ dialog: false, inputBox: true })
      expect(logLines()).toEqual([])
    })
  }
})

/**
 * The 0.5.0-beta.1 negative cases (identifying text drawn dim): with the dim
 * text kept as a second verdict they are all detected now, and each logs one
 * disagreement line.
 */
describe('dim identifying text: now detected (fail closed) + one log line', () => {
  const r = read('ansi-2.1.156/waiting-permission-multiopt.ansi.txt')
  const lines = r.split('\n')
  const idx = (re: RegExp) => lines.findIndex((l) => re.test(stripAll(l)))
  const footer = idx(DIALOG_PATTERNS.escFooter)
  const question = idx(DIALOG_PATTERNS.proceedQuestion)
  const options = lines
    .map((l, i) => (DIALOG_PATTERNS.numberedOption.test(stripAll(l).replace('❯', ' ')) ? i : -1))
    .filter((i) => i >= 0)
  const dimmed = (which: number[]) =>
    lines.map((l, i) => (which.includes(i) ? `\x1b[2m${stripAll(l)}\x1b[0m` : l)).join('\n')

  const cases: { name: string; which: () => number[]; stripped: { dialog: boolean; reason: string | null } }[] = [
    { name: 'dim footer', which: () => [footer], stripped: { dialog: true, reason: 'proceed-question' } },
    { name: 'dim footer + question', which: () => [footer, question], stripped: { dialog: true, reason: 'option-list' } },
    { name: 'dim footer + question + options', which: () => [footer, question, ...options], stripped: { dialog: false, reason: null } },
  ]

  for (const c of cases) {
    it(`${c.name} → dialog:true, one log line`, () => {
      expect(options).toHaveLength(3)
      const raw = dimmed(c.which())
      const det = detectDialogScreen(raw, { session: 'ist--w' })
      expect(det.dialog).toBe(true)
      expect(det.inputBox).toBe(false)
      expect(det.dimDisagree).toBe(true)
      // both dialog → stripDim side's reason; only kept → kept's reason
      expect(det.reason).toBe(c.stripped.dialog ? c.stripped.reason : 'esc-footer')

      const log = logLines()
      expect(log).toHaveLength(1)
      const pkgVer = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8')).version
      expect(log[0]).toEqual({
        v: 1,
        ts: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        session: 'ist--w',
        stripped: c.stripped,
        kept: { dialog: true, reason: 'esc-footer' },
        ver: pkgVer,
      })
      const day = readdirSync(dimDisagreeLogDir())
      expect(day).toEqual([`${log[0].ts.slice(0, 10)}.jsonl`])
      // no screen contents in the log
      const text = readFileSync(join(dimDisagreeLogDir(), day[0]), 'utf-8')
      expect(text).not.toContain('Do you want to proceed?')
      expect(text).not.toContain('Esc to cancel')
      expect(text.split('\n').filter(Boolean)).toHaveLength(1)
    })
  }

  it('isSessionWaiting (screen path, raw capture) blocks on the hidden case', async () => {
    const raw = dimmed([footer, question, ...options])
    const st = await isSessionWaiting('ist--w', { skipServer: true, capture: async () => raw })
    expect(st).toMatchObject({ waiting: true, detail: 'permission', source: 'screen', reason: 'esc-footer', dimDisagree: true })
    expect(logLines()).toHaveLength(1)
  })

  it('IST_MESSENGER_EVENTLOG=0 → no log, verdict unchanged', () => {
    vi.stubEnv('IST_MESSENGER_EVENTLOG', '0')
    expect(detectDialogScreen(dimmed([footer, question, ...options]), { session: 'x' }).dialog).toBe(true)
    expect(existsSync(dimDisagreeLogDir())).toBe(false)
  })

  it('a write failure is ignored, verdict unchanged', () => {
    // ~/.ist is a file → mkdir fails
    writeFileSync(join(home, '.ist'), 'not a dir')
    expect(() => detectDialogScreen(dimmed([footer]), { session: 'x' })).not.toThrow()
    expect(detectDialogScreen(dimmed([footer, question, ...options])).dialog).toBe(true)
  })
})
