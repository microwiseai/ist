/**
 * shellWords / dqUnescape vs a REAL bash (independent oracle): for every input without
 * expansion or control operators, the words must equal what bash produced in the legacy
 * `exec(<string>)` path. Expansions stay literal; operators throw.
 */
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'child_process'
import { shellWords, dqUnescape, ShellSyntaxError } from './shellWords.js'

/** Words bash produces for the raw shell syntax `s` (test-controlled, expansion-free inputs). */
function bashWords(s: string): string[] {
  const out = execFileSync('bash', ['-c', `printf '%s\\0' ${s}`], { encoding: 'utf-8' })
  if (out === '\0' && s.trim() === '') return [] // printf with no args prints one empty field
  const parts = out.split('\0')
  parts.pop()
  return parts
}

const RAW_CASES = [
  `foo`,
  `=ist--foo:0.0`,
  `a b   c`,
  `'single quoted' tail`,
  `"double quoted" "x\\"y" "a\\\\b" "keep\\n"`,
  `mix'ed'"parts"here`,
  `''`,
  `a '' b`,
  `back\\ slash\\'q`,
  `'it'\\''s'`,
  `''\\''claude'\\'' '\\''a b'\\'''`,
  `"\\$HOME" "\\\`bt\\\`"`,
  `C-c Enter`,
  `=name:`,
  `line\\\ncontinued`,
]

describe('shellWords matches bash word splitting / quote removal', () => {
  for (const c of RAW_CASES) {
    it(JSON.stringify(c), () => {
      expect(shellWords(c)).toEqual(bashWords(c))
    })
  }
})

describe('dqUnescape matches bash double-quote semantics', () => {
  const DQ_CASES = ['plain', 'a \\"b\\"', '\\$x \\`y\\`', 'a\\\\b', 'keep\\n \\t', 'multi\\\nline', '#{pane_id}']
  for (const c of DQ_CASES) {
    it(JSON.stringify(c), () => {
      expect([dqUnescape(c)]).toEqual(bashWords(`"${c}"`))
    })
  }
})

describe('expansion is never evaluated; operators throw', () => {
  it('double-quoted content: $VAR / $(cmd) / backticks are kept literally', () => {
    expect(dqUnescape('$(id) `id` $HOME')).toBe('$(id) `id` $HOME')
    expect(shellWords('"$(id) `id`" \'$(id)\'')).toEqual(['$(id) `id`', '$(id)'])
  })

  it('raw syntax: $VAR literal; unquoted $(…) / backticks refused', () => {
    expect(shellWords('a $HOME')).toEqual(['a', '$HOME'])
    expect(() => shellWords('a $(id)')).toThrow(ShellSyntaxError)
    expect(() => shellWords('a `id`')).toThrow(/command substitution/)
  })

  it.each([';', '&', '|', '<', '>', '(', ')'])('unquoted %s throws', (op) => {
    expect(() => shellWords(`a ${op} b`)).toThrow(ShellSyntaxError)
  })

  it('quoted operators are fine; comments and unterminated quotes throw', () => {
    expect(shellWords(`'a;b' "c|d"`)).toEqual(['a;b', 'c|d'])
    expect(() => shellWords('a #comment')).toThrow(ShellSyntaxError)
    expect(shellWords('a#b')).toEqual(['a#b']) // mid-word # is literal (as in sh)
    expect(() => shellWords(`'open`)).toThrow(ShellSyntaxError)
    expect(() => shellWords(`"open`)).toThrow(ShellSyntaxError)
  })
})
