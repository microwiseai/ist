/**
 * bashDanger — structured built-in DENY for bash commands (D10, scoped-rules-design §5.2).
 *
 * The legacy denylist matched regexes against the WHOLE command string, so a
 * search term (`grep -r password src/`), a sed replacement, a heredoc / string
 * literal containing `rm -rf /tmp/…`, or a shebang `#!/usr/bin/env node`
 * written by echo all became DENY (critical). Here every rule is judged on the
 * program that actually runs and on its operands:
 *
 *   rm -r/-R/--recursive with an absolute, ~, $HOME, `*` or `../` operand
 *   mkfs*, dd if=…, sudo / doas, su -, chmod 777, chown root
 *   git push -f/--force…, git reset --hard origin…
 *   curl|wget … | sh/bash
 *   output redirect to /dev/sdX
 *   WRITE to /etc/, /usr/bin, /var/log (redirect, rm/mv/cp dest/tee/touch/
 *   chmod/chown/ln/install/truncate/mkdir/sed -i/dd of=) — reading is fine
 *
 * CODE contexts are analysed recursively: `$( … )`, backticks, `sh|bash -c '…'`,
 * `eval …`, `find … -exec …`, `ssh host '…'`, heredocs fed to a shell. Code
 * passed to other interpreters (`node -e`, `python -c`, `perl -e`, …) cannot
 * be parsed, so the legacy destructive text patterns are applied to it.
 *
 * Secret WORDS (password/secret/credentials/api_key/.env) are no longer DENY:
 * they moved to the sensitive-path operand check (sensitivePath.ts, D9).
 * Pure.
 */

import { parseShell, effectiveWords, unwrapWords, programOf, redirectTargets, type SimpleCommand } from './shellWords.js';

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const SYSTEM_PATH = /^(?:\/etc\/|\/usr\/bin(?:\/|$)|\/var\/log(?:\/|$))/;
/** Destructive text patterns for code we cannot parse (interpreter -e/-c strings). */
export const DESTRUCTIVE_TEXT_PATTERNS: RegExp[] = [
  /rm\s+(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\s+[\/~*]/,
  /\bmkfs/,
  /\bdd\s+if=/,
  /\bsudo\s+/,
  /\bchmod\s+0?777\b/,
  /curl.*\|\s*(ba)?sh/,
  /wget.*\|\s*(ba)?sh/,
  />\s*\/dev\/sd[a-z]/,
];
const INTERPRETER_CODE_FLAGS: Record<string, RegExp> = {
  node: /^(-e|-p|--eval|--print)$/,
  bun: /^(-e|--eval)$/,
  deno: /^(eval)$/,
  python: /^-c$/,
  python3: /^-c$/,
  perl: /^-[a-zA-Z]*[eE]$/,
  ruby: /^-[a-zA-Z]*e$/,
  php: /^-r$/,
};

function operands(args: string[]): string[] {
  const out: string[] = [];
  let end = false;
  for (const a of args) {
    if (!end && a === '--') { end = true; continue; }
    if (!end && a.startsWith('-') && a.length > 1) continue;
    if (/^(\d*|&)(>>|>\||>|<>|<)/.test(a)) continue;
    out.push(a);
  }
  return out;
}

function isRecursiveFlag(a: string): boolean {
  return a === '--recursive' || /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(a);
}

/** Paths this simple command WRITES (approximate, for system-path checks). */
function writtenPaths(prog: string, args: string[]): string[] {
  const ops = operands(args);
  switch (prog) {
    case 'rm': case 'rmdir': case 'unlink': case 'mv': case 'tee': case 'touch': case 'chmod': case 'chown': case 'chgrp':
    case 'truncate': case 'mkdir': case 'shred':
      return ops;
    case 'cp': case 'ln': case 'install': case 'rsync': case 'scp':
      return ops.length >= 2 ? [ops[ops.length - 1]] : [];
    case 'sed': case 'perl':
      return args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place')) ? ops.slice(1) : [];
    case 'dd': {
      const of = args.find((a) => a.startsWith('of='));
      return of ? [of.slice(3)] : [];
    }
    default:
      return [];
  }
}

/** Danger label for one simple command (no recursion), or null. */
function simpleDanger(c: SimpleCommand, prev: SimpleCommand | undefined): string | null {
  const w = effectiveWords(c.words);
  for (const t of redirectTargets(c.words, 'out')) {
    if (/^\/dev\/sd[a-z]/.test(t)) return `redirect to ${t}`;
    if (SYSTEM_PATH.test(t)) return `write to system path ${t}`;
  }
  if (!w.length) return null;
  const prog = programOf(w);
  const args = w.slice(1);

  if ((c.prevOp === '|' || c.prevOp === '|&') && (prog === 'sh' || prog === 'bash') && prev) {
    const pp = programOf(effectiveWords(prev.words));
    if (pp === 'curl' || pp === 'wget') return `${pp} | ${prog}`;
  }
  switch (prog) {
    case 'rm':
      if (args.some(isRecursiveFlag)) {
        const hit = operands(args).find((o) => /^[\/~]/.test(o) || /^\$\{?HOME\b/.test(o) || o === '*' || o === '..' || o.startsWith('../'));
        if (hit) return `rm -r ${hit}`;
      }
      break;
    case 'dd':
      if (args.some((a) => a.startsWith('if='))) return 'dd if=';
      break;
    case 'sudo':
    case 'doas':
      return prog;
    case 'su':
      if (args[0]?.startsWith('-')) return 'su -';
      break;
    case 'chmod':
      if (args.some((a) => /^0?777$/.test(a))) return 'chmod 777';
      break;
    case 'chown':
      if (args.some((a) => /^root(?::|$)/.test(a))) return 'chown root';
      break;
    case 'git': {
      let a = args;
      while (a.length && a[0].startsWith('-')) {
        const o = a[0];
        a = a.slice(1);
        if (/^(-C|-c|--git-dir|--work-tree|--namespace)$/.test(o) && a.length) a = a.slice(1);
      }
      if (a[0] === 'push' && a.slice(1).some((x) => x === '-f' || x.startsWith('--force') || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(x))) return 'git push --force';
      if (a[0] === 'reset' && a.includes('--hard') && a.slice(1).some((x) => x.startsWith('origin'))) return 'git reset --hard origin';
      break;
    }
  }
  if (prog.startsWith('mkfs')) return 'mkfs';
  const sys = writtenPaths(prog, args).find((p) => SYSTEM_PATH.test(p));
  if (sys) return `write to system path ${sys}`;
  return null;
}

/** Code strings this simple command runs (shell -c, eval, find -exec, ssh, heredoc to a shell). */
function codeArgs(c: SimpleCommand): { shell: string[]; foreign: string[] } {
  const w = effectiveWords(c.words);
  const prog = programOf(w);
  const args = w.slice(1);
  const shell: string[] = [];
  const foreign: string[] = [];
  if (SHELLS.has(prog)) {
    const ci = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
    if (ci >= 0 && args[ci + 1] !== undefined) shell.push(args[ci + 1]);
    shell.push(...c.heredocs);
  } else if (prog === 'eval') {
    shell.push(args.join(' '));
  } else if (prog === 'find') {
    for (let i = 0; i < args.length; i++) {
      if (/^-(exec|execdir|ok|okdir)$/.test(args[i])) {
        const end = args.findIndex((x, j) => j > i && (x === ';' || x === '+' || x === '\\;'));
        shell.push(args.slice(i + 1, end < 0 ? undefined : end).join(' '));
      }
    }
  } else if (prog === 'ssh') {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) i += /^-[bcDEeFIiJLlmOopQRSWw]$/.test(args[i]) ? 2 : 1;
    if (args.length > i + 1) shell.push(args.slice(i + 1).join(' '));
  } else {
    const flag = INTERPRETER_CODE_FLAGS[prog.replace(/\d+(\.\d+)*$/, '') === 'python' ? 'python' : prog];
    if (flag) {
      for (let i = 0; i < args.length; i++) if (flag.test(args[i]) && args[i + 1] !== undefined) foreign.push(args[i + 1]);
    }
  }
  return { shell, foreign };
}

/**
 * Label prefix for "could not be judged" (QA 1002 LOW): nesting too deep or a
 * parser error. Not a DENY — callers route it to human review.
 */
export const UNDETERMINABLE = 'undeterminable';
export const MAX_DANGER_DEPTH = 5;

/** True for a findDangerousCommand label that means "could not be judged". */
export function isUndeterminable(label: string | null | undefined): boolean {
  return !!label && label.startsWith(UNDETERMINABLE);
}

/**
 * Built-in danger label for a bash command, or null. Never throws. A command
 * that cannot be judged (code nested deeper than MAX_DANGER_DEPTH, parser
 * error) yields an `undeterminable: …` label instead of null (= "safe").
 */
export function findDangerousCommand(command: string, depth = 0): string | null {
  if (!command) return null;
  if (depth > MAX_DANGER_DEPTH) return `${UNDETERMINABLE}: code nested deeper than ${MAX_DANGER_DEPTH} levels`;
  // A real danger anywhere wins over "undeterminable" elsewhere (DENY must not
  // be downgraded to review): remember the first undeterminable, keep scanning.
  let undetermined: string | null = null;
  const sub = (code: string): string | null => {
    const r = findDangerousCommand(code, depth + 1);
    if (isUndeterminable(r)) { undetermined ??= r; return null; }
    return r;
  };
  try {
    const parsed = parseShell(command);
    let prev: SimpleCommand | undefined;
    for (const c of parsed.commands) {
      const d = simpleDanger(c, prev);
      if (d) return d;
      // 2.6.11: wrapper options we cannot parse (env -S …) or code run by
      // find -exec/-ok → a human looks; a real danger found later still wins.
      const u = unwrapWords(c.words);
      const why = u.error ?? (programOf(u.words) === 'find' && u.words.some((x) => /^-(exec|execdir|ok|okdir)$/.test(x)) ? 'find runs a command' : undefined);
      if (why) undetermined ??= `${UNDETERMINABLE}: ${why}`;
      const { shell, foreign } = codeArgs(c);
      for (const s of shell) {
        const r = sub(s);
        if (r) return r;
      }
      for (const f of foreign) {
        const re = DESTRUCTIVE_TEXT_PATTERNS.find((p) => p.test(f));
        if (re) return `interpreter code matches ${re.source}`;
      }
      prev = c;
    }
    for (const code of parsed.nested) {
      const r = sub(code);
      if (r) return r;
    }
  } catch (e) {
    return `${UNDETERMINABLE}: parser error (${e instanceof Error ? e.message : String(e)})`;
  }
  return undetermined;
}
