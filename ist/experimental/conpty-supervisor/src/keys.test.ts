import { describe, it, expect } from 'vitest'
import { keyNameToBytes, UnknownKeyNameError } from './keys.js'

const E = '\x1b'

describe('keyNameToBytes — tmux send-keys key-name system', () => {
  it('maps the previous MVP subset unchanged (Enter/Escape/Tab/Space/BSpace/C-c/C-d)', () => {
    expect(keyNameToBytes('Enter')).toBe('\r')
    expect(keyNameToBytes('Escape')).toBe(E)
    expect(keyNameToBytes('Tab')).toBe('\t')
    expect(keyNameToBytes('Space')).toBe(' ')
    expect(keyNameToBytes('BSpace')).toBe('\x7f')
    expect(keyNameToBytes('C-c')).toBe('\x03')
    expect(keyNameToBytes('C-d')).toBe('\x04')
  })

  it('arrows: normal vs application cursor mode (DECCKM)', () => {
    expect(['Up', 'Down', 'Right', 'Left'].map((k) => keyNameToBytes(k))).toEqual([`${E}[A`, `${E}[B`, `${E}[C`, `${E}[D`])
    expect(keyNameToBytes('Up', { applicationCursorKeys: true })).toBe(`${E}OA`)
    expect(keyNameToBytes('Left', { applicationCursorKeys: true })).toBe(`${E}OD`)
  })

  it('navigation / editing keys (tmux input_key_defaults) incl. aliases', () => {
    expect(keyNameToBytes('Home')).toBe(`${E}[1~`)
    expect(keyNameToBytes('End')).toBe(`${E}[4~`)
    expect(keyNameToBytes('IC')).toBe(`${E}[2~`)
    expect(keyNameToBytes('Insert')).toBe(`${E}[2~`)
    expect(keyNameToBytes('DC')).toBe(`${E}[3~`)
    expect(keyNameToBytes('Delete')).toBe(`${E}[3~`)
    for (const k of ['PPage', 'PageUp', 'PgUp']) expect(keyNameToBytes(k)).toBe(`${E}[5~`)
    for (const k of ['NPage', 'PageDown', 'PgDn']) expect(keyNameToBytes(k)).toBe(`${E}[6~`)
    expect(keyNameToBytes('BTab')).toBe(`${E}[Z`)
  })

  it('F1–F12', () => {
    const expected = [`${E}OP`, `${E}OQ`, `${E}OR`, `${E}OS`, `${E}[15~`, `${E}[17~`, `${E}[18~`, `${E}[19~`, `${E}[20~`, `${E}[21~`, `${E}[23~`, `${E}[24~`]
    expect(Array.from({ length: 12 }, (_, i) => keyNameToBytes(`F${i + 1}`))).toEqual(expected)
  })

  it('keypad', () => {
    expect(keyNameToBytes('KP0')).toBe('0')
    expect(keyNameToBytes('KP9')).toBe('9')
    expect(keyNameToBytes('KP/')).toBe('/')
    expect(keyNameToBytes('KP-')).toBe('-')
    expect(keyNameToBytes('KPEnter')).toBe('\r')
  })

  it('named keys are case-insensitive (tmux strcasecmp)', () => {
    expect(keyNameToBytes('enter')).toBe('\r')
    expect(keyNameToBytes('ESCAPE')).toBe(E)
    expect(keyNameToBytes('pageup')).toBe(`${E}[5~`)
    expect(keyNameToBytes('c-C')).toBe('\x03')
  })

  it('C-<x>: control characters', () => {
    expect(keyNameToBytes('C-a')).toBe('\x01')
    expect(keyNameToBytes('C-z')).toBe('\x1a')
    expect(keyNameToBytes('C-A')).toBe('\x01')
    expect(keyNameToBytes('^c')).toBe('\x03')
    expect(keyNameToBytes('C-[')).toBe(E)
    expect(keyNameToBytes('C-\\')).toBe('\x1c')
    expect(keyNameToBytes('C-_')).toBe('\x1f')
    expect(keyNameToBytes('C-@')).toBe('\x00')
    expect(keyNameToBytes('C-Space')).toBe('\x00')
    expect(keyNameToBytes('C-?')).toBe('\x7f')
  })

  it('M-<x>: ESC prefix (chars and plain keys); C-M- combined', () => {
    expect(keyNameToBytes('M-x')).toBe(`${E}x`)
    expect(keyNameToBytes('M-Enter')).toBe(`${E}\r`)
    expect(keyNameToBytes('M-BSpace')).toBe(`${E}\x7f`)
    expect(keyNameToBytes('C-M-a')).toBe(`${E}\x01`)
    expect(keyNameToBytes('M-C-a')).toBe(`${E}\x01`)
  })

  it('S-<x>: uppercase char, S-Tab = BTab', () => {
    expect(keyNameToBytes('S-a')).toBe('A')
    expect(keyNameToBytes('S-Tab')).toBe(`${E}[Z`)
  })

  it('modified cursor / function keys use xterm CSI 1;<mod> forms', () => {
    expect(keyNameToBytes('S-Up')).toBe(`${E}[1;2A`)
    expect(keyNameToBytes('M-Up')).toBe(`${E}[1;3A`)
    expect(keyNameToBytes('C-Left')).toBe(`${E}[1;5D`)
    expect(keyNameToBytes('C-S-Right')).toBe(`${E}[1;6C`)
    // modified arrows ignore DECCKM (xterm/tmux behaviour)
    expect(keyNameToBytes('C-Up', { applicationCursorKeys: true })).toBe(`${E}[1;5A`)
    expect(keyNameToBytes('S-Home')).toBe(`${E}[1;2H`)
    expect(keyNameToBytes('C-End')).toBe(`${E}[1;5F`)
    expect(keyNameToBytes('C-DC')).toBe(`${E}[3;5~`)
    expect(keyNameToBytes('S-PageUp')).toBe(`${E}[5;2~`)
    expect(keyNameToBytes('S-F1')).toBe(`${E}[1;2P`)
    expect(keyNameToBytes('C-F5')).toBe(`${E}[15;5~`)
  })

  it('a single character is sent as itself (tmux accepts one-char keys)', () => {
    expect(keyNameToBytes('y')).toBe('y')
    expect(keyNameToBytes('1')).toBe('1')
    expect(keyNameToBytes('-')).toBe('-')
    expect(keyNameToBytes('한')).toBe('한')
  })

  it('unknown key names THROW instead of being typed as literal text', () => {
    for (const k of ['Dwon', 'hello', 'F13', 'KP10', 'X-a', 'C-', 'Enter Enter', '']) {
      expect(() => keyNameToBytes(k)).toThrow(UnknownKeyNameError)
    }
    expect(() => keyNameToBytes('Dwon')).toThrow(/unknown key name: "Dwon"/)
  })

  it('unrepresentable modifier combos throw (no silent drop of the modifier)', () => {
    expect(() => keyNameToBytes('C-Enter')).toThrow(UnknownKeyNameError)
    expect(() => keyNameToBytes('S-Escape')).toThrow(UnknownKeyNameError)
    expect(() => keyNameToBytes('C-1')).toThrow(UnknownKeyNameError)
  })
})
