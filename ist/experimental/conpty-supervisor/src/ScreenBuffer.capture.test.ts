/**
 * Capture fidelity additions: joinWrapped (tmux `capture-pane -J`) and renderAnsi(lines)
 * (tmux `-e -S -N` — previously `lines` was ignored for ansi). Defaults are unchanged.
 */
import { describe, it, expect } from 'vitest'
import { ScreenBuffer } from './ScreenBuffer.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function fed(data: string, cols = 10, rows = 5): Promise<ScreenBuffer> {
  const sb = new ScreenBuffer({ cols, rows, scrollback: 100 })
  sb.write(data)
  await sleep(30) // @xterm/headless parses asynchronously
  return sb
}

describe('ScreenBuffer joinWrapped', () => {
  it('default keeps soft-wrapped rows split (unchanged); joinWrapped joins them', async () => {
    const sb = await fed('0123456789ABCDE\r\nnext')
    expect(sb.renderPlain()).toBe('0123456789\nABCDE\nnext')
    expect(sb.renderPlain({ joinWrapped: true })).toBe('0123456789ABCDE\nnext')
  })

  it('a space at the wrap boundary survives the join (segment rendered untrimmed)', async () => {
    const sb = await fed('012345678 abc\r\n')
    expect(sb.renderPlain({ joinWrapped: true })).toBe('012345678 abc')
  })

  it('hard newlines are never joined', async () => {
    const sb = await fed('short\r\nline2\r\n')
    expect(sb.renderPlain({ joinWrapped: true })).toBe('short\nline2')
  })

  it('works with scrollback capture too', async () => {
    let data = ''
    for (let i = 0; i < 8; i++) data += `r${i}\r\n`
    data += 'WRAPWRAPWRAPWRAP\r\n'
    const sb = await fed(data)
    const joined = sb.renderPlainWithScrollback(50, { joinWrapped: true })
    expect(joined).toContain('WRAPWRAPWRAPWRAP')
    expect(joined).toContain('r0')
    expect(sb.renderPlainWithScrollback(50)).toContain('WRAPWRAPWR\nAPWRAP')
  })
})

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '')

describe('ScreenBuffer renderAnsi (tmux capture-pane -e parity, 0.5)', () => {
  it('omitted → viewport only; lines → the last N history rows + viewport', async () => {
    let data = ''
    for (let i = 0; i < 30; i++) data += `L${String(i).padStart(2, '0')}\r\n`
    const sb = await fed(data, 20, 5)
    const view = sb.renderAnsi()
    expect(view).not.toContain('L25')
    expect(view).toContain('L29')
    const limited = sb.renderAnsi(2)
    expect(limited).not.toContain('L00')
    expect(limited).toContain('L29')
    // viewport (5 rows: L26..L29 + cursor line) + 2 history rows (L24, L25)
    expect(limited).toContain('L24')
    expect(limited).not.toContain('L23')
    expect(strip(limited)).toBe(sb.renderPlainWithScrollback(2))
  })

  it('runs of spaces are literal spaces, never cursor moves', async () => {
    const sb = await fed('\x1b[2mesc   to   interrupt\x1b[0m   x', 40, 3)
    const a = sb.renderAnsi()
    expect(a).not.toMatch(/\x1b\[\d*C/)
    expect(strip(a)).toBe('esc   to   interrupt   x')
    expect(a).toBe('\x1b[0;2mesc   to   interrupt\x1b[0m   x')
  })

  it('one line per screen row: soft-wrapped rows stay split', async () => {
    const sb = await fed('0123456789ABCDE\r\nnext')
    expect(strip(sb.renderAnsi())).toBe('0123456789\nABCDE\nnext')
  })

  it('lines are self-contained (reset at EOL, SGR reopened on the next row)', async () => {
    const sb = await fed('\x1b[31;1mred\r\nstill\x1b[0m plain', 20, 3)
    expect(sb.renderAnsi().split('\n')).toEqual(['\x1b[0;1;31mred\x1b[0m', '\x1b[0;1;31mstill\x1b[0m plain'])
  })

  it('palette 8-15, 256 and truecolor fg/bg', async () => {
    const sb = await fed('\x1b[91ma\x1b[38;5;200mb\x1b[48;2;1;2;3mc\x1b[0m', 20, 2)
    expect(sb.renderAnsi()).toBe('\x1b[0;91ma\x1b[0;38;5;200mb\x1b[0;38;5;200;48;2;1;2;3mc\x1b[0m')
  })

  it('wide chars are emitted once; unwritten cells trimmed, written trailing spaces kept like plain', async () => {
    const sb = await fed('한글 ok\r\nprompt$ ', 20, 3)
    expect(sb.renderAnsi()).toBe('한글 ok\nprompt$ ')
    expect(sb.renderAnsi()).toBe(sb.renderPlain())
  })
})
