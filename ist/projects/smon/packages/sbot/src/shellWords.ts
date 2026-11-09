/**
 * shellWords — a small, forgiving shell tokenizer for safety analysis.
 *
 * Unlike smon-approval's segmentCommand (which REFUSES anything it cannot
 * reason about), this never fails: it splits a command line into simple
 * commands (words after quote removal) and separates DATA from CODE so callers
 * can judge only what actually runs:
 *   - quoted strings stay inside their word (data for echo/grep/…; the caller
 *     decides when an argument is code, e.g. `sh -c '…'`);
 *   - `$( … )` / backtick bodies are returned as nested code strings;
 *   - heredoc bodies are attached to the command that owns them (data, unless
 *     that command is a shell interpreter);
 *   - subshell / brace / control keywords are treated as separators or skipped.
 * Pure, no I/O.
 */

export interface SimpleCommand {
  /**
   * Words after quote removal. A redirect operator starts its own word and its
   * target stays attached when written without space (`x>out` → `x`, `>out`).
   */
  words: string[];
  /** Operator that preceded this command ('' for the first). */
  prevOp: string;
  /** Heredoc bodies fed to this command. */
  heredocs: string[];
}

export interface ShellParse {
  commands: SimpleCommand[];
  /** Code from `$( … )` and backticks (to analyse recursively). */
  nested: string[];
}

/** Read a balanced `$( … )` body starting at input[start] === '('. Returns [body, endIndex]. */
function readParen(input: string, start: number): [string, number] {
  let depth = 0;
  let i = start;
  let quote: string | null = null;
  for (; i < input.length; i++) {
    const c = input[i];
    if (quote) {
      if (c === '\\' && quote === '"') { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '\\') { i++; continue; }
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) return [input.slice(start + 1, i), i]; }
  }
  return [input.slice(start + 1), input.length - 1];
}

export function parseShell(input: string): ShellParse {
  const commands: SimpleCommand[] = [];
  const nested: string[] = [];
  let words: string[] = [];
  let cur = '';
  let inWord = false;
  let prevOp = '';
  let pendingHeredocs: Array<{ delim: string; strip: boolean; cmd: SimpleCommand | null }> = [];
  let current: SimpleCommand | null = null;

  const endWord = (): void => {
    if (inWord) words.push(cur);
    cur = '';
    inWord = false;
  };
  const curCmd = (): SimpleCommand => {
    if (!current) current = { words, prevOp, heredocs: [] };
    return current;
  };
  const endCmd = (op: string): void => {
    endWord();
    if (words.length) {
      const c = curCmd();
      c.words = words;
      commands.push(c);
      prevOp = op;
    } else if (op && op !== '\n') {
      prevOp = op;
    }
    words = [];
    current = null;
  };

  const n = input.length;
  let i = 0;
  while (i < n) {
    const c = input[i];

    if (c === '\\') {
      if (input[i + 1] === '\n') { i += 2; continue; }
      if (i + 1 < n) cur += input[i + 1];
      inWord = true;
      i += 2;
      continue;
    }
    if (c === "'") {
      const close = input.indexOf("'", i + 1);
      const end = close < 0 ? n : close;
      cur += input.slice(i + 1, end);
      inWord = true;
      i = end + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < n && input[j] !== '"') {
        const d = input[j];
        if (d === '\\' && j + 1 < n) { cur += input[j + 1]; j += 2; continue; }
        if (d === '$' && input[j + 1] === '(' && input[j + 2] !== '(') {
          const [body, end] = readParen(input, j + 1);
          nested.push(body);
          cur += '$(…)';
          j = end + 1;
          continue;
        }
        if (d === '`') {
          const close = input.indexOf('`', j + 1);
          const end = close < 0 ? n : close;
          nested.push(input.slice(j + 1, end));
          cur += '`…`';
          j = end + 1;
          continue;
        }
        cur += d;
        j++;
      }
      inWord = true;
      i = j + 1;
      continue;
    }
    if (c === '$' && input[i + 1] === '(') {
      const [body, end] = readParen(input, i + 1);
      if (input[i + 2] !== '(') nested.push(body); // $(( )) is arithmetic
      cur += '$(…)';
      inWord = true;
      i = end + 1;
      continue;
    }
    if (c === '`') {
      const close = input.indexOf('`', i + 1);
      const end = close < 0 ? n : close;
      nested.push(input.slice(i + 1, end));
      cur += '`…`';
      inWord = true;
      i = end + 1;
      continue;
    }
    if (c === '<' && input[i + 1] === '<' && input[i + 2] !== '<') {
      // heredoc: <<[-] DELIM  (quotes around DELIM removed)
      endWord();
      let j = i + 2;
      let strip = false;
      if (input[j] === '-') { strip = true; j++; }
      while (input[j] === ' ' || input[j] === '\t') j++;
      let delim = '';
      while (j < n && !/[\s;&|<>()]/.test(input[j])) {
        if (input[j] !== "'" && input[j] !== '"' && input[j] !== '\\') delim += input[j];
        j++;
      }
      pendingHeredocs.push({ delim, strip, cmd: curCmd() });
      i = j;
      continue;
    }
    if (c === '\n') {
      endCmd('\n');
      i++;
      // consume heredoc bodies that start on the next line
      for (const h of pendingHeredocs) {
        const body: string[] = [];
        while (i < n) {
          let e = input.indexOf('\n', i);
          if (e < 0) e = n;
          const line = input.slice(i, e);
          i = e + 1;
          if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break;
          body.push(line);
        }
        h.cmd?.heredocs.push(body.join('\n'));
      }
      pendingHeredocs = [];
      continue;
    }
    if (c === '&' && input[i + 1] === '&') { endCmd('&&'); i += 2; continue; }
    if (c === '|' && input[i + 1] === '|') { endCmd('||'); i += 2; continue; }
    if (c === '|' && input[i + 1] === '&') { endCmd('|&'); i += 2; continue; }
    if (c === '|' && input[i - 1] !== '>') { endCmd('|'); i++; continue; }
    if (c === ';') { endCmd(';'); i += input[i + 1] === ';' ? 2 : 1; continue; }
    if (c === '&' && input[i - 1] !== '>' && input[i - 1] !== '<' && input[i + 1] !== '>') { endCmd('&'); i++; continue; }
    if (c === '(' || c === ')') { endCmd(';'); i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { endWord(); i++; continue; }
    // QA HIGH (1002): an unquoted redirect operator starts a NEW word even
    // without whitespace — `x>/etc/crontab`, `cat -n<.env`, `printf x>/dev/sdb`
    // — unless the word so far is only an fd number / `&` / operator chars
    // (`2>&1`, `&>f`, `<>f`, `>|f`). Quoted text never reaches here.
    const opStart = c === '>' || c === '<' || (c === '&' && input[i + 1] === '>');
    if (opStart && inWord && !/^(\d+|&)?[<>|&]*$/.test(cur)) endWord();
    cur += c;
    inWord = true;
    i++;
  }
  endCmd('');
  return { commands, nested };
}

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const CONTROL = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'for', 'in', 'case', 'esac', '{', '}', '!', 'time', 'coproc']);
const WRAPPERS = new Set(['env', 'command', 'builtin', 'nohup', 'nice', 'timeout', 'stdbuf', 'exec', 'xargs', 'ionice', 'chrt', 'setsid', 'unbuffer']);

/**
 * Drop leading assignments, control keywords and wrapper commands (with their
 * options) so words[0] is the program that really runs. `for x in a b` and
 * `case` headers yield [] (nothing to judge).
 */
export function effectiveWords(words: string[]): string[] {
  return unwrapWords(words).words;
}

/**
 * GNU env options (2.6.11 hotfix): `-C/--chdir` and `-u/--unset` take a value,
 * so `env -C /x glpkg publish` runs glpkg, not `/x`. `-S`/`--split-string` and
 * unknown options cannot be judged → `error` (callers: undeterminable); the
 * words after the bad option are still returned so real danger stays visible.
 */
function skipEnvOptions(w: string[]): { words: string[]; error?: string } {
  while (w.length) {
    const o = w[0];
    if (o === '--') return { words: w.slice(1) };
    if (!o.startsWith('-') && !ASSIGN.test(o)) return { words: w };
    w = w.slice(1);
    if (o === '-' || ASSIGN.test(o)) continue;
    if (/^--(help|version)$/.test(o)) return { words: [] };
    if (o.startsWith('--')) {
      if (/^--(ignore-environment|null|debug|list-signal-handling|(ignore|default|block)-signal(=.*)?)$/.test(o)) continue;
      if (/^--(unset|chdir)=/.test(o)) continue;
      if (/^--(unset|chdir)$/.test(o)) { w = w.slice(1); continue; }
      return { words: w, error: `env option ${o}` };
    }
    for (let k = 1; k < o.length; k++) {
      if ('i0v'.includes(o[k])) continue;
      if (o[k] === 'u' || o[k] === 'C') { if (k === o.length - 1) w = w.slice(1); break; }
      return { words: w, error: `env option ${o}` };
    }
  }
  return { words: w };
}

/** effectiveWords plus `error` when a wrapper's options could not be parsed (env -S, unknown env option). */
export function unwrapWords(words: string[]): { words: string[]; error?: string } {
  let w = words;
  let error: string | undefined;
  for (let guard = 0; guard < 16 && w.length; guard++) {
    const h = w[0];
    if (ASSIGN.test(h)) { w = w.slice(1); continue; }
    if (h === 'for' || h === 'case' || h === 'select') return { words: [], error };
    if (CONTROL.has(h)) { w = w.slice(1); continue; }
    const base = h.replace(/^.*\//, '');
    if (base === 'env') {
      const r = skipEnvOptions(w.slice(1));
      w = r.words;
      error ??= r.error;
      continue;
    }
    if (WRAPPERS.has(base)) {
      w = w.slice(1);
      while (w.length && (w[0].startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(w[0]) || ASSIGN.test(w[0]))) {
        const opt = w[0];
        w = w.slice(1);
        if (/^-(n|I|L|P|s|u|k|d|E|i|o|e|c|p)$/.test(opt) && w.length) w = w.slice(1);
      }
      continue;
    }
    break;
  }
  return { words: w, error };
}

/** Program name (basename, lower-case) of an effective word list. */
export function programOf(w: string[]): string {
  return (w[0] ?? '').replace(/^.*\//, '').toLowerCase();
}

/** Redirect targets in a word list (`>f`, `> f`, `2>>f`, `&>f`, `<f`, `< f`). */
export function redirectTargets(words: string[], kind: 'out' | 'in' | 'any' = 'any'): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    if (/^\d*<<</.test(words[i])) continue; // here-string: data, not a file
    const m = /^(\d*|&)(>>|>\||>|<>|<)(&?)(.*)$/.exec(words[i]);
    if (!m) continue;
    const isIn = m[2] === '<';
    if (kind === 'out' && isIn) continue;
    if (kind === 'in' && !isIn) continue;
    if (m[3] === '&' && /^\d*-?$/.test(m[4])) continue; // fd dup (>&2)
    const t = m[4] || words[i + 1];
    if (t) out.push(t);
  }
  return out;
}
