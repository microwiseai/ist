/**
 * ScreenBuffer — capture-pane fidelity engine.
 *
 * Wraps @xterm/headless (the VS Code terminal VT engine) so that pty onData bytes are fed
 * into a real 2D cell grid. This is the R1 resolution proven in the spike: absolute cursor
 * addressing, spinner overwrite, and colored cells reconstruct correctly — where the in-house
 * line/region parsers cannot. `renderPlain()` == tmux `capture-pane -p`; `renderAnsi()` ==
 * `capture-pane -e` (own per-row SGR serializer).
 */

// @xterm/headless is CommonJS. Under real Node ESM, named imports
// fail ("Named export 'Terminal' not found"); vitest's esbuild interop hides this. Use
// createRequire for runtime, and `import type` for the compile-time types.
import { createRequire } from 'node:module'
import type { Terminal as TerminalType } from '@xterm/headless'

const nodeRequire = createRequire(import.meta.url)
const { Terminal } = nodeRequire('@xterm/headless') as { Terminal: typeof TerminalType }

export interface RenderOptions {
  /** tmux `capture-pane -J`: join soft-wrapped rows into one line. Default false. */
  joinWrapped?: boolean
}

export interface ScreenBufferOptions {
  cols?: number
  rows?: number
  /** Scrollback lines retained by the emulator. */
  scrollback?: number
}

export class ScreenBuffer {
  private readonly term: TerminalType
  readonly cols: number
  readonly rows: number

  constructor(opts: ScreenBufferOptions = {}) {
    this.cols = opts.cols ?? 80
    this.rows = opts.rows ?? 24
    this.term = new Terminal({
      cols: this.cols,
      rows: this.rows,
      allowProposedApi: true,
      scrollback: opts.scrollback ?? 1000,
    })
  }

  /** Feed raw pty output. */
  write(data: string): void {
    this.term.write(data)
  }

  resize(cols: number, rows: number): void {
    this.term.resize(cols, rows)
  }

  /**
   * DECSET 2004 (bracketed paste) as last set by the APP's output stream. tmux `paste-buffer -p`
   * wraps a paste in ESC[200~/ESC[201~ only while the pane has this mode on — sendText mirrors that.
   * Note: @xterm/headless parses writes asynchronously, so this reflects output parsed so far.
   */
  get bracketedPasteMode(): boolean {
    return this.term.modes.bracketedPasteMode
  }

  /** DECCKM (application cursor keys) — selects ESC O A vs ESC [ A for arrow key names. */
  get applicationCursorKeysMode(): boolean {
    return this.term.modes.applicationCursorKeysMode
  }

  /**
   * Rendered visible screen as plain text (trailing blank lines trimmed).
   * Equivalent to tmux `capture-pane -p`.
   */
  renderPlain(opts: RenderOptions = {}): string {
    const buf = this.term.buffer.active
    return this.renderRows(buf.viewportY, buf.viewportY + this.term.rows, opts.joinWrapped === true)
  }

  /**
   * Rendered screen with scrollback, plain text. `lines` caps how many scrollback rows
   * above the viewport top to include (tmux `capture-pane -S -N`).
   */
  renderPlainWithScrollback(lines: number, opts: RenderOptions = {}): string {
    const buf = this.term.buffer.active
    const bottom = buf.viewportY + this.term.rows
    const top = Math.max(0, buf.viewportY - lines)
    return this.renderRows(top, bottom, opts.joinWrapped === true)
  }

  /**
   * Rows [top, bottom) as plain text, trailing blank lines trimmed.
   * joinWrapped (tmux `capture-pane -J`): a soft-wrapped continuation row (xterm `isWrapped`) is
   * appended to the previous row instead of starting a new line; the segment before a wrap is
   * rendered UNtrimmed so a space at the wrap boundary survives. joinWrapped=false → exactly the
   * previous per-row rendering (right-trimmed rows).
   */
  private renderRows(top: number, bottom: number, joinWrapped: boolean): string {
    const buf = this.term.buffer.active
    const out: string[] = []
    for (let y = top; y < bottom; y++) {
      const line = buf.getLine(y)
      if (!line) {
        out.push('')
        continue
      }
      const continues = joinWrapped && y + 1 < bottom && buf.getLine(y + 1)?.isWrapped === true
      const text = line.translateToString(!continues)
      if (joinWrapped && line.isWrapped && y > top && out.length > 0) out[out.length - 1] += text
      else out.push(text)
    }
    while (out.length && out[out.length - 1].trim() === '') out.pop()
    return out.join('\n')
  }

  /**
   * ANSI-preserving capture. Equivalent to tmux `capture-pane -e` (0.5+):
   *   - same rows as the plain render: viewport only, or `lines` history rows above it (tmux
   *     `-S -N`); one output line per screen row (soft-wrapped rows are NOT joined), trailing blank
   *     rows trimmed — so `stripAnsi(renderAnsi(n))` === `renderPlainWithScrollback(n)`.
   *   - text is literal: runs of spaces are real spaces (the previous addon-serialize output used
   *     cursor moves `ESC[nC`, which broke every consumer rule containing a space).
   *   - only SGR escapes; each line is self-contained (opens with its own SGR, ends with `ESC[0m`
   *     when attributes are on) so a consumer can process lines independently.
   * Before 0.5, omitting `lines` serialized the whole scrollback; it is now viewport-only like tmux.
   */
  renderAnsi(lines?: number): string {
    const buf = this.term.buffer.active
    const bottom = buf.viewportY + this.term.rows
    const top = lines === undefined ? buf.viewportY : Math.max(0, buf.viewportY - lines)
    const out: string[] = []
    const cell = buf.getNullCell()
    for (let y = top; y < bottom; y++) {
      const line = buf.getLine(y)
      if (!line) {
        out.push('')
        continue
      }
      // Last cell worth emitting: anything written (incl. a written space — the plain render keeps
      // those too), or an unwritten cell with a visible background/attr.
      let end = -1
      for (let x = line.length - 1; x >= 0; x--) {
        line.getCell(x, cell)
        if (cell.getChars() !== '' || !cell.isBgDefault() || cell.isInverse() || cell.isUnderline() || cell.isStrikethrough()) {
          end = x
          break
        }
      }
      let text = ''
      let cur = ''
      for (let x = 0; x <= end; x++) {
        line.getCell(x, cell)
        if (cell.getWidth() === 0) continue // trailing half of a wide char
        const sgr = sgrOf(cell)
        if (sgr !== cur) {
          text += sgr === '' ? '\x1b[0m' : `\x1b[0;${sgr}m`
          cur = sgr
        }
        text += cell.getChars() || ' '
      }
      if (cur !== '') text += '\x1b[0m'
      out.push(text)
    }
    while (out.length && out[out.length - 1].replace(/\x1b\[[0-9;]*m/g, '').trim() === '') out.pop()
    return out.join('\n')
  }

  lineCount(): number {
    const plain = this.renderPlain()
    return plain === '' ? 0 : plain.split('\n').length
  }

  dispose(): void {
    this.term.dispose()
  }
}

type CellType = ReturnType<TerminalType['buffer']['active']['getNullCell']>

/** SGR parameter list for a cell ('' = all default). */
function sgrOf(c: CellType): string {
  if (c.isAttributeDefault()) return ''
  const p: string[] = []
  if (c.isBold()) p.push('1')
  if (c.isDim()) p.push('2')
  if (c.isItalic()) p.push('3')
  if (c.isUnderline()) p.push('4')
  if (c.isBlink()) p.push('5')
  if (c.isInverse()) p.push('7')
  if (c.isInvisible()) p.push('8')
  if (c.isStrikethrough()) p.push('9')
  if (c.isOverline()) p.push('53')
  if (c.isFgRGB()) {
    const v = c.getFgColor()
    p.push(`38;2;${(v >> 16) & 255};${(v >> 8) & 255};${v & 255}`)
  } else if (c.isFgPalette()) {
    const v = c.getFgColor()
    p.push(v < 8 ? `${30 + v}` : v < 16 ? `${90 + v - 8}` : `38;5;${v}`)
  }
  if (c.isBgRGB()) {
    const v = c.getBgColor()
    p.push(`48;2;${(v >> 16) & 255};${(v >> 8) & 255};${v & 255}`)
  } else if (c.isBgPalette()) {
    const v = c.getBgColor()
    p.push(v < 8 ? `${40 + v}` : v < 16 ? `${100 + v - 8}` : `48;5;${v}`)
  }
  return p.join(';')
}
