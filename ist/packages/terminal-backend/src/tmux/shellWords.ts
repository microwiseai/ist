/**
 * POSIX shell WORD semantics without a shell — used by TmuxBackend's argv execution (0.4.0) to
 * hand tmux the exact argument bytes the legacy `exec(<shell string>)` path produced, minus the
 * shell's code-execution surface.
 *
 * Legacy TmuxBackend built strings like  tmux send-keys -t "=x:0.0" "<keys>" Enter  and ran them
 * through `/bin/sh -c`. Two token shapes existed:
 *   - backend-double-quoted tokens  "…"  → the shell applied double-quote rules: `\$ \` \" \\`
 *     and `\<newline>` were unescaped (callers such as terminal-display PRE-ESCAPE for this),
 *     and `$…` / backticks were EXPANDED (the injection path). → `dqUnescape`
 *   - caller-provided raw shell syntax (quoteTarget/quoteCommand/quoteOptionValue:false,
 *     sendKeysQuote:'none', bare key names) → split into words with quote removal. → `shellWords`
 *
 * Both functions reproduce quote removal / escaping EXACTLY, so every input that legacy delivered
 * without expansion yields byte-identical tmux arguments. Expansion syntax (`$VAR`, `$(…)`,
 * backticks, globs) is NOT evaluated — it is delivered literally. That is the intended fix: the
 * value the caller wrote reaches tmux, never the output of a command it smuggled in.
 * In raw (unquoted) syntax, shell control operators (`; & | < > ( )`), unquoted command
 * substitution (`$(…)`, backticks) and an unquoted `#` comment THROW — there is no shell to run
 * them and no shell-string fallback. (`$VAR` is kept literally.)
 */

export class ShellSyntaxError extends Error {
  constructor(input: string, why: string) {
    super(`argv conversion refused (${why}): ${JSON.stringify(input)}`)
    this.name = 'ShellSyntaxError'
  }
}

/** Characters a backslash escapes inside double quotes (POSIX 2.2.3). */
const DQ_ESCAPABLE = new Set(['$', '`', '"', '\\'])

/**
 * The value the shell would produce for `"<s>"` — i.e. the content of a double-quoted token.
 * `\$ \` \" \\` → the char, `\<newline>` → removed, any other `\x` kept verbatim. Unescaped `$`,
 * backticks and `"` are kept literally (no expansion, no quote termination).
 */
export function dqUnescape(s: string): string {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\\' && i + 1 < s.length) {
      const n = s[i + 1]
      if (DQ_ESCAPABLE.has(n)) {
        out += n
        i++
        continue
      }
      if (n === '\n') {
        i++
        continue
      }
    }
    out += c
  }
  return out
}

const OPERATORS = new Set([';', '&', '|', '<', '>', '(', ')'])
const BLANK = new Set([' ', '\t', '\n'])

/**
 * Split raw shell syntax into the argv words the shell would produce (quote removal, backslash
 * escapes, adjacent-part concatenation, `''` → empty word). Expansions are left literal; control
 * operators / comments / unterminated quotes throw ShellSyntaxError.
 */
export function shellWords(s: string): string[] {
  const words: string[] = []
  let cur = ''
  let inWord = false
  let i = 0
  while (i < s.length) {
    const c = s[i]
    if (BLANK.has(c)) {
      if (inWord) {
        words.push(cur)
        cur = ''
        inWord = false
      }
      i++
      continue
    }
    if (c === '\\' && s[i + 1] === '\n') {
      // line continuation: removed entirely (neither starts nor ends a word)
      i += 2
      continue
    }
    if (c === '#' && !inWord) throw new ShellSyntaxError(s, 'unquoted comment')
    if (OPERATORS.has(c)) throw new ShellSyntaxError(s, `unquoted shell operator ${c}`)
    // Unquoted command substitution in caller syntax (`…` or $(…), the latter caught by `(`
    // above) was code execution in legacy — refuse rather than guess.
    if (c === '`') throw new ShellSyntaxError(s, 'unquoted command substitution')
    inWord = true
    if (c === "'") {
      const end = s.indexOf("'", i + 1)
      if (end === -1) throw new ShellSyntaxError(s, 'unterminated single quote')
      cur += s.slice(i + 1, end)
      i = end + 1
      continue
    }
    if (c === '"') {
      let j = i + 1
      let body = ''
      for (;;) {
        if (j >= s.length) throw new ShellSyntaxError(s, 'unterminated double quote')
        const d = s[j]
        if (d === '"') break
        if (d === '\\' && j + 1 < s.length) {
          body += d + s[j + 1]
          j += 2
          continue
        }
        body += d
        j++
      }
      cur += dqUnescape(body)
      i = j + 1
      continue
    }
    if (c === '\\') {
      if (i + 1 >= s.length) {
        cur += '\\' // trailing lone backslash: sh keeps it literally
        i++
        continue
      }
      cur += s[i + 1]
      i += 2
      continue
    }
    cur += c
    i++
  }
  if (inWord) words.push(cur)
  return words
}
