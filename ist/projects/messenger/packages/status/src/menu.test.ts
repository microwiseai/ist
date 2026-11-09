import { describe, it, expect } from 'vitest'
import { parseMenu, isEndingStartupMenu } from './menu'

describe('parseMenu', () => {
  it('numbered options with a wrapped continuation', () => {
    const m = parseMenu([
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      '   2. Yes, and always allow access to /ws/x',
      '      target-ws from this project',
      '   3. No',
      '',
      ' Esc to cancel · Tab to amend',
    ])
    expect(m).toEqual({
      start: 1,
      end: 4,
      options: [
        { n: 1, text: 'Yes', focused: true },
        { n: 2, text: 'Yes, and always allow access to /ws/x target-ws from this project', focused: false },
        { n: 3, text: 'No', focused: false },
      ],
    })
  })

  it('unnumbered options, focus not first', () => {
    const m = parseMenu([' Title', '', '   Alpha', ' ❯ Beta', '   Gamma', '', ' footer'])
    expect(m?.options.map((o) => [o.text, o.focused])).toEqual([
      ['Alpha', false],
      ['Beta', true],
      ['Gamma', false],
    ])
  })

  it('no focus marker → null', () => {
    expect(parseMenu(['  1. a', '  2. b'])).toBeNull()
  })
})

describe('isEndingStartupMenu', () => {
  const base = [' ❯ No, exit', '   Yes, I trust this folder', '', ' Enter to confirm · Esc to cancel']
  it('unnumbered + decline focused + confirm footer → true', () => {
    expect(isEndingStartupMenu(base)).toBe(true)
  })
  it('focus on the accepting option → false', () => {
    expect(isEndingStartupMenu([' No, exit'.replace(' ', '   '), ' ❯ Yes, I trust this folder', '', base[3]])).toBe(false)
  })
  it('no footer below → false', () => {
    expect(isEndingStartupMenu(base.slice(0, 2))).toBe(false)
  })
  it('single option → false', () => {
    expect(isEndingStartupMenu([' ❯ Exit', '', base[3]])).toBe(false)
  })
})
