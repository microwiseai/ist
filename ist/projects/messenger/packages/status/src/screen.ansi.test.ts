/**
 * v0.5.0-beta.1: real permission dialogs captured with `capture-pane -e`
 * (ANSI kept) run through the same path as capturePaneText:
 * raw → stripDim → detectDialog / isSessionWaiting.
 *
 * stripDim drops dim (SGR 2) text so Claude's ghost suggestions are not read
 * as typed input. The risk it carries: if the text that identifies a dialog
 * (footer, question, options) were drawn dim, it would be dropped too. These
 * tests pin which dim spans the real captures contain, and show (negative
 * cases) what a dim identifying phrase does to the result.
 */
import { describe, it, expect, vi } from 'vitest'

const mockGetStatus = vi.fn()
vi.mock('@ist/detector-client', () => ({
  DetectionClient: vi.fn().mockImplementation(() => ({
    getStatus: mockGetStatus,
    getAllStatuses: () => new Map(),
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn(),
    isConnected: true,
  })),
}))

import { readFileSync } from 'fs'
import { join } from 'path'
import { detectDialog, stripDim } from './screen'
import { isSessionWaiting } from './waiting'
import { clearDetectors } from './detector'
import { DIALOG_PATTERNS } from './patterns'

const DIR = 'ansi-2.1.156'
const raw = (n: string) => readFileSync(join(__dirname, '__fixtures__', DIR, n), 'utf-8')

const ESC_RE = /\x1b\[[0-9;:?]*[A-Za-z@`~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
/** Remove every escape sequence, keeping all text (dim included) */
const stripAll = (s: string) => s.replace(ESC_RE, '')

/**
 * Independent oracle: the dim (SGR 2) spans of each line, as
 * {line, text}, computed per line from the raw capture (stripDim's output
 * is then checked against "all text minus these spans").
 */
function dimSpans(s: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = []
  s.split('\n').forEach((ln, line) => {
    let dim = false
    let cur = ''
    for (const part of ln.split(/(\x1b\[[0-9;:?]*[A-Za-z@`~])/)) {
      const m = /^\x1b\[([0-9;]*)m$/.exec(part)
      if (m) {
        const ps = m[1] === '' ? ['0'] : m[1].split(';')
        const was = dim
        for (let k = 0; k < ps.length; k++) {
          if (['38', '48', '58'].includes(ps[k])) k += ps[k + 1] === '5' ? 2 : ps[k + 1] === '2' ? 4 : 0
          else if (ps[k] === '2') dim = true
          else if (ps[k] === '0' || ps[k] === '' || ps[k] === '22') dim = false
        }
        if (was && !dim && cur) {
          out.push({ line, text: cur })
          cur = ''
        }
        continue
      }
      if (part.startsWith('\x1b')) continue
      if (dim) cur += part
    }
    if (cur) out.push({ line, text: cur })
  })
  return out
}

const isIdentifying = (l: string) =>
  DIALOG_PATTERNS.escFooter.test(l) ||
  DIALOG_PATTERNS.proceedQuestion.test(l) ||
  DIALOG_PATTERNS.selectedOption.test(l) ||
  DIALOG_PATTERNS.numberedOption.test(l) ||
  DIALOG_PATTERNS.ynPrompt.test(l)

const FIXTURES: { file: string; dimSpans: { line: number; text: string }[] }[] = [
  { file: 'waiting-permission.ansi.txt', dimSpans: [] },
  { file: 'waiting-permission-bash.ansi.txt', dimSpans: [] },
  { file: 'waiting-permission-multiopt.ansi.txt', dimSpans: [] },
  {
    // diff gutter line numbers above the dialog are dim
    file: 'idle-done-summary.ansi.txt',
    dimSpans: [
      { line: 0, text: ' 4 ' },
      { line: 1, text: ' 5 ' },
      { line: 2, text: ' 6 ' },
    ],
  },
]

describe(`real ANSI permission dialogs (${DIR}): raw → stripDim → detectDialog`, () => {
  it('has the 4 permission captures', () => expect(FIXTURES).toHaveLength(4))

  for (const { file, dimSpans: expected } of FIXTURES) {
    describe(file, () => {
      const r = raw(file)
      const plain = stripDim(r)

      it('is a real -e capture and stripDim removes every escape', () => {
        expect(r).toMatch(/\x1b\[38;5;\d+m/)
        expect(plain).not.toContain('\x1b')
      })

      it('detectDialog → open permission dialog, reason esc-footer', () => {
        expect(detectDialog(plain)).toEqual({ dialog: true, reason: 'esc-footer', inputBox: false })
      })

      it('isSessionWaiting (screen path, capture = stripDim(raw)) → waiting', async () => {
        const st = await isSessionWaiting('s', { skipServer: true, capture: async () => stripDim(r) })
        expect(st).toMatchObject({ waiting: true, detail: 'permission', source: 'screen', reason: 'esc-footer' })
      })

      it('server says waiting + this screen → stays blocked (not overridden)', async () => {
        clearDetectors()
        mockGetStatus.mockReset().mockReturnValue({ primary: 'waiting' })
        const st = await isSessionWaiting('s', {
          capture: async () => stripDim(r),
          sessionCheck: async () => 'exists',
          serverWaitMs: 200,
          connectTimeoutMs: 200,
        })
        expect(st).toMatchObject({ waiting: true, detail: 'permission', source: 'server', reason: 'esc-footer' })
      })

      it('exactly these SGR 2 spans are dropped', () => {
        expect(dimSpans(r)).toEqual(expected)
        // stripDim output = all text minus exactly those spans
        const all = stripAll(r).split('\n')
        const pl = plain.split('\n')
        expect(pl).toHaveLength(all.length)
        all.forEach((l, i) => {
          const spans = expected.filter((s) => s.line === i)
          let want = l
          for (const s of spans) want = want.replace(s.text, '')
          expect(pl[i], `line ${i}`).toBe(want)
        })
      })

      it('no identifying dialog text is dim (guard: fails if a capture dims footer/question/options)', () => {
        const dimLines = new Set(dimSpans(r).map((s) => s.line))
        const all = stripAll(r).split('\n')
        const hit = [...dimLines].filter((i) => {
          const spanText = dimSpans(r).filter((s) => s.line === i).map((s) => s.text).join('')
          return isIdentifying(all[i]) || isIdentifying(spanText)
        })
        expect(hit).toEqual([])
      })

      it('stripDim does not change the verdict vs keeping all text', () => {
        expect(detectDialog(plain)).toEqual(detectDialog(stripAll(r)))
      })
    })
  }
})

/**
 * Negative cases built from a real capture: wrap identifying lines in SGR 2.
 * They document what stripDim alone does — the identifying text is lost and
 * detection degrades, down to "no dialog". v0.5.0-beta.2: the screen path
 * (detectDialogScreen) also judges the dim-kept text and now detects all three
 * (see screen.dim.test.ts).
 */
describe('negative: identifying dialog text drawn dim is dropped by stripDim', () => {
  const r = raw('waiting-permission-multiopt.ansi.txt')
  const lines = r.split('\n')
  const idx = (re: RegExp) => {
    const i = lines.findIndex((l) => re.test(stripAll(l)))
    expect(i).toBeGreaterThanOrEqual(0)
    return i
  }
  const footer = idx(DIALOG_PATTERNS.escFooter)
  const question = idx(DIALOG_PATTERNS.proceedQuestion)
  const options = lines
    .map((l, i) => (DIALOG_PATTERNS.numberedOption.test(stripAll(l).replace('❯', ' ')) ? i : -1))
    .filter((i) => i >= 0)
  const dimmed = (which: number[]) =>
    lines.map((l, i) => (which.includes(i) ? `\x1b[2m${stripAll(l)}\x1b[0m` : l)).join('\n')

  it('baseline: 3 options found', () => expect(options).toHaveLength(3))

  it('dim footer → footer text gone, falls back to proceed-question', () => {
    const p = stripDim(dimmed([footer]))
    expect(p).not.toContain('Esc to cancel')
    expect(detectDialog(p)).toEqual({ dialog: true, reason: 'proceed-question', inputBox: false })
    // without stripDim the footer would still be seen
    expect(detectDialog(stripAll(dimmed([footer]))).reason).toBe('esc-footer')
  })

  it('dim footer + question → falls back to option-list', () => {
    const p = stripDim(dimmed([footer, question]))
    expect(p).not.toContain('Do you want to proceed?')
    expect(detectDialog(p)).toEqual({ dialog: true, reason: 'option-list', inputBox: false })
  })

  it('dim footer + question + options → dialog NOT detected (the risk)', () => {
    const p = stripDim(dimmed([footer, question, ...options]))
    expect(detectDialog(p).dialog).toBe(false)
    expect(detectDialog(stripAll(dimmed([footer, question, ...options]))).dialog).toBe(true)
  })

  it('the guard above catches it: identifying text appears among the dim spans', () => {
    const spans = dimSpans(dimmed([footer]))
    expect(spans.some((s) => DIALOG_PATTERNS.escFooter.test(s.text))).toBe(true)
  })
})
