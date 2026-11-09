import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { parseDialog } from './dialog'
import { dialogFingerprint } from './fingerprint'

/** Real capture: __fixtures__/linux-2.1.319/SOURCE.md. Tests with edited input say `constructed`. */
const REAL = readFileSync(join(__dirname, '__fixtures__/linux-2.1.319/dialog-pipe-edges.txt'), 'utf-8')

describe('parseDialog keeps an ASCII "|" at the edge of a line (v0.5.4)', () => {
  it('real screen: the command reads as it will run', () => {
    const d = parseDialog(REAL)!
    expect(d.kind).toBe('command')
    expect(d.command).toBe("printf 'ok\\nerr\\n' |\ngrep err \\\n| tee out.txt")
  })

  it('real screen: the rest of the dialog is parsed as before', () => {
    const d = parseDialog(REAL)!
    expect(d.title).toMatch(/^Bash command \/ /)
    expect(d.question).toBe('Do you want to proceed?')
    expect(d.options.map((o) => o.n)).toEqual([1, 2, 3, 4])
    expect(d.focused?.n).toBe(1)
    expect(d.footer).toBe('Esc to cancel · Tab to amend')
  })

  it('constructed: box borders are still removed, the "|" inside them stays', () => {
    const edited = REAL.replace(' │ | tee out.txt', ' ┃ | tee out.txt ┃').replace(' │ grep err \\', ' │ grep err \\ │')
    expect(edited).not.toBe(REAL)
    expect(parseDialog(edited)!.command).toBe("printf 'ok\\nerr\\n' |\ngrep err \\\n| tee out.txt")
  })

  it('constructed: frame top above the pane, the visible tail keeps its "|" too', () => {
    const lines = REAL.split('\n')
    const firstCommandLine = lines.findIndex((l) => l.includes("│ printf 'ok"))
    const d = parseDialog(lines.slice(firstCommandLine).join('\n'))!
    expect(d.command).toBe("printf 'ok\\nerr\\n' |\ngrep err \\\n| tee out.txt")
  })
})

describe('dialogFingerprint is not changed by the parseDialog fix (v0.5.4)', () => {
  it('real screen: same value as 0.5.3', () => {
    expect(dialogFingerprint(REAL)).toBe('842a74a7f0b4')
    expect(parseDialog(REAL)!.fingerprint).toBe('842a74a7f0b4')
  })

  it('constructed: known limit, commands that differ only by an edge "|" have one value', () => {
    const edited = REAL.replace(' │ | tee out.txt', ' │ tee out.txt')
    expect(parseDialog(edited)!.command).not.toBe(parseDialog(REAL)!.command)
    expect(dialogFingerprint(edited)).toBe(dialogFingerprint(REAL))
  })
})
