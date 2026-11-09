/**
 * Terminal Emulator for processing ANSI escape sequences
 *
 * This actually processes cursor movements, clears, and writes like a real terminal
 * to produce clean, readable output from raw terminal logs.
 *
 * Based on: tool-packages/log-cleaner/terminal-emulator.js
 */

export class TerminalEmulator {
  private width: number
  private height: number
  private buffer: string[][]
  private cursorX: number
  private cursorY: number
  private maxY: number

  constructor(width: number = 200, height: number = 50000) {
    this.width = width
    this.height = height
    this.buffer = Array(height).fill(null).map(() => Array(width).fill(' '))
    this.cursorX = 0
    this.cursorY = 0
    this.maxY = 0
  }

  reset(): void {
    // Clear buffer and reset cursor position
    for (let y = 0; y <= this.maxY && y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        this.buffer[y][x] = ' '
      }
    }
    this.cursorX = 0
    this.cursorY = 0
    this.maxY = 0
    this.pending = ''
  }

  /**
   * Start index of an INCOMPLETE escape sequence at the end of `text`, or -1.
   *
   * Streaming callers (PipePaneProcessor) feed arbitrary read chunks, so a sequence such as
   * `ESC[38;5;246m` can be split across two write() calls. Parsed eagerly, the first half is
   * dropped and the second half is printed as literal text (`[38;5;246mline 23`) — the line is
   * then garbled/"missing" in the .txt log. The tail is held back and prepended to the next write.
   */
  private static incompleteEscapeStart(text: string): number {
    const j = text.lastIndexOf('\x1B')
    if (j < 0) return -1
    const seq = text.slice(j)
    if (seq.length > 256) return -1 // not a real sequence — never hold unbounded data
    if (seq.length === 1) return j
    const next = seq[1]
    if (next === '[') return /^\x1B\[[0-9;?]*[^0-9;?]/.test(seq) ? -1 : j
    if (next === ']') return /[\x07\x1B]/.test(seq.slice(2)) ? -1 : j
    if (next === '(' || next === ')') return seq.length >= 3 ? -1 : j
    if (next === '?') return /^\x1B\?[0-9;]*[^0-9;]/.test(seq) ? -1 : j
    return -1
  }

  private pending = ''

  write(input: string): void {
    let text = this.pending + input
    this.pending = ''
    const cut = TerminalEmulator.incompleteEscapeStart(text)
    if (cut >= 0) {
      this.pending = text.slice(cut)
      text = text.slice(0, cut)
    }
    for (let i = 0; i < text.length; i++) {
      const char = text[i]

      if (char === '\n') {
        this.cursorX = 0
        this.cursorY++
        if (this.cursorY >= this.height) this.cursorY = this.height - 1
      } else if (char === '\r') {
        this.cursorX = 0
      } else if (char === '\x1B') {
        // ANSI escape sequence
        i = this.handleEscape(text, i)
      } else {
        // Regular character
        if (this.cursorY < this.height && this.cursorX < this.width) {
          this.buffer[this.cursorY][this.cursorX] = char
          this.maxY = Math.max(this.maxY, this.cursorY)
        }
        this.cursorX++
        if (this.cursorX >= this.width) {
          this.cursorX = 0
          this.cursorY++
          if (this.cursorY >= this.height) this.cursorY = this.height - 1
        }
      }
    }
  }

  private handleEscape(text: string, start: number): number {
    let i = start + 1

    if (i >= text.length) return start

    const next = text[i]

    // CSI sequences: ESC [
    if (next === '[') {
      i++
      let params = ''
      while (i < text.length && text[i].match(/[0-9;?]/)) {
        params += text[i]
        i++
      }
      if (i < text.length) {
        const cmd = text[i]
        this.handleCSI(params, cmd)
        return i
      }
    }
    // OSC sequences: ESC ]
    else if (next === ']') {
      i++
      while (i < text.length && text[i] !== '\x07' && text[i] !== '\x1B') {
        i++
      }
      return i
    }
    // Other sequences: ESC ( or ESC )
    else if (next === '(' || next === ')' || next === '>' || next === '=') {
      return i + 1
    }
    // DEC private modes: ESC ?
    else if (next === '?') {
      i++
      while (i < text.length && text[i].match(/[0-9;]/)) i++
      if (i < text.length && (text[i] === 'h' || text[i] === 'l')) i++
      return i
    }

    return i
  }

  private handleCSI(params: string, cmd: string): void {
    const nums = params.split(';').map(n => parseInt(n) || 0)

    switch (cmd) {
      case 'A': // Cursor up
        this.cursorY = Math.max(0, this.cursorY - (nums[0] || 1))
        break
      case 'B': // Cursor down
        this.cursorY = Math.min(this.height - 1, this.cursorY + (nums[0] || 1))
        break
      case 'C': // Cursor forward
        this.cursorX = Math.min(this.width - 1, this.cursorX + (nums[0] || 1))
        break
      case 'D': // Cursor back
        this.cursorX = Math.max(0, this.cursorX - (nums[0] || 1))
        break
      case 'H': // Cursor position
      case 'f':
        this.cursorY = Math.min(this.height - 1, Math.max(0, (nums[0] || 1) - 1))
        this.cursorX = Math.min(this.width - 1, Math.max(0, (nums[1] || 1) - 1))
        break
      case 'J': // Clear screen
        if (nums[0] === 2 || nums[0] === 3) {
          // Clear entire screen
          this.buffer = Array(this.height).fill(null).map(() => Array(this.width).fill(' '))
        }
        break
      case 'K': // Clear line
        if (nums[0] === 2) {
          // Clear entire line
          for (let x = 0; x < this.width; x++) {
            this.buffer[this.cursorY][x] = ' '
          }
        } else if (nums[0] === 0 || !nums[0]) {
          // Clear from cursor to end of line
          for (let x = this.cursorX; x < this.width; x++) {
            this.buffer[this.cursorY][x] = ' '
          }
        } else if (nums[0] === 1) {
          // Clear from start of line to cursor
          for (let x = 0; x <= this.cursorX; x++) {
            this.buffer[this.cursorY][x] = ' '
          }
        }
        break
      case 'G': // Cursor horizontal absolute
        this.cursorX = Math.min(this.width - 1, Math.max(0, (nums[0] || 1) - 1))
        break
      case 'm': // SGR (colors, styles) - ignore
        break
      // Ignore cursor visibility, modes, etc.
      case 'h':
      case 'l':
        break
    }
  }

  getOutput(): string {
    // Convert buffer to string, trimming trailing spaces
    const lines: string[] = []
    for (let y = 0; y <= this.maxY; y++) {
      let line = this.buffer[y].join('').trimEnd()
      lines.push(line)
    }

    // Remove leading empty lines
    while (lines.length > 0 && lines[0].trim() === '') {
      lines.shift()
    }

    // Remove trailing empty lines
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
      lines.pop()
    }

    // Compress consecutive empty lines (max 2 consecutive blank lines)
    const compressed: string[] = []
    let emptyCount = 0

    for (const line of lines) {
      if (line.trim() === '') {
        emptyCount++
        if (emptyCount <= 2) {
          compressed.push(line)
        }
      } else {
        emptyCount = 0
        compressed.push(line)
      }
    }

    return compressed.join('\n')
  }
}
