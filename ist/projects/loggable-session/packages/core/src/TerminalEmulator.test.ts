/**
 * TerminalEmulator — chunk-split invariance (Linux .txt "3 of 150 lines missing", capability
 * matrix L2 by-product). PipePaneProcessor feeds arbitrary raw-file read chunks; an escape
 * sequence split across two write() calls used to leak as literal text (`[38;5;246mline 23`),
 * so the line no longer matched in the .txt. Output must not depend on where the stream is cut.
 */
import { describe, it, expect } from 'vitest'
import { TerminalEmulator } from './TerminalEmulator'

function render(parts: string[]): string {
  const e = new TerminalEmulator(200, 300)
  for (const p of parts) e.write(p)
  return e.getOutput()
}

// Ink-style stream: erase the 2-line dynamic region, commit a colored line, redraw the spinner;
// plus an OSC title, a charset designator and a DEC private mode.
let STREAM = '\x1b]0;✳ demo\x07\x1b(B\x1b[?25l'
for (let i = 1; i <= 30; i++) {
  STREAM += '\x1b[2K\x1b[1A\x1b[2K\x1b[G'
  STREAM += `\x1b[38;5;246mline ${i} ✻\x1b[39m\r\n`
  STREAM += '\x1b[2m* thinking...\x1b[22m\r\n'
}

describe('TerminalEmulator — chunk-split invariance', () => {
  it('every 2-way split of the stream renders identically to the unsplit stream', () => {
    const ref = render([STREAM])
    for (let i = 1; i <= 30; i++) expect(ref).toMatch(new RegExp(`^line ${i} ✻$`, 'm'))
    const bad: number[] = []
    for (let k = 1; k < STREAM.length; k++) {
      if (render([STREAM.slice(0, k), STREAM.slice(k)]) !== ref) bad.push(k)
    }
    expect(bad).toEqual([])
  })

  it('byte-by-byte feeding renders identically', () => {
    expect(render([...STREAM])).toBe(render([STREAM]))
  })

  it('a lone trailing ESC is held, not dropped, until the next write', () => {
    expect(render(['ab\x1b', '[2Dc'])).toBe('cb')
  })
})
