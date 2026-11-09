/**
 * sensitivePath — D9 (scoped-rules-design §5.1): a SAFE / allow-rule match must
 * not auto-approve a command whose operands point at credentials.
 *
 * Judged on resolved path OPERANDS (not on the raw text), so search terms
 * (`grep -r token src/`), sed scripts, awk programs and echo/printf data do not
 * count. A hit means "a human should look" (NO_MATCH), not DENY.
 *
 * Sensitive (component-based, glob-aware):
 *   ~/.npmrc ~/.netrc ~/.git-credentials ~/.pgpass ~/.pypirc   (any directory)
 *   .ssh/ .aws/ .gnupg/ components, ~/.config/gh/
 *   ~/.ist/…credentials* / …*token* / …auth*
 *   *.pem *.key *.p12 *.pfx *.jks *.keystore
 *   .env / .env.*   (except .env.example|sample|template|dist|default(s))
 *   /etc/shadow /etc/gshadow /etc/sudoers
 *   path-like operands whose file name contains credential / secret / token /
 *   password / api_key and whose extension is not source code or docs
 *   (src/tokenPreflight.ts and docs/password-policy.md are fine).
 * Pure; `home` injectable for tests.
 */

import { homedir } from 'os';
import { parseShell, effectiveWords, programOf, redirectTargets } from './shellWords.js';

const SECRET_FILES = ['.npmrc', '.netrc', '.git-credentials', '.pgpass', '.pypirc'];
const SECRET_DIRS = ['.ssh', '.aws', '.gnupg'];
const KEY_EXT = /\.(pem|key|p12|pfx|jks|keystore)$/i;
const ENV_FILE = /^\.env(\..+)?$/;
const ENV_EXAMPLE = /^\.env\.(example|sample|template|dist|defaults?)$/i;
const SECRET_WORD = /(credential|secret|token|passw(or)?d|api[_-]?key)/i;
/** Extensions of code / docs: a file NAMED like tokenPreflight.ts is code, not a secret. */
const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|c|h|cc|cpp|hpp|cs|swift|scala|sh|bash|zsh|ps1|md|mdx|rst|html|css|scss|vue|svelte|map|d\.ts|snap|test\.ts|spec\.ts)$/i;
const SYSTEM_SECRETS = ['/etc/shadow', '/etc/gshadow', '/etc/sudoers'];

function globRe(g: string): RegExp {
  let re = '';
  for (const c of g) re += c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${re}$`);
}
/**
 * How a glob component is matched:
 *  - 'shell': bash pathname expansion, dotglob off — a component not starting
 *    with '.' never matches a dot-name (`*` does not reach `.ssh`).
 *  - 'find':  find -name/-path fnmatch without FNM_PERIOD — `*rc` matches `.npmrc`.
 */
export type GlobMode = 'shell' | 'find';

/** A component made only of wildcards (`*`, `**`, `?`) — it names nothing in particular. */
const PURE_WILDCARD = /^[*?]+$/;

/**
 * Principle (2.6.3): a wildcard is sensitive only when it actually POINTS at a
 * secret — its literal text names it (`*rc`, `.ss*`, `*token*`) or it sits
 * under a literally-named sensitive directory — never merely because it COULD
 * match one (`decisions/*`, `~/.ist/smon/escalations/*`, `~/.ist/sessions/*.json`).
 */
/**
 * A wildcard component whose only literal text is dots (`.*`, `.??*`, `*.*`,
 * `**`) names nothing in particular. It could match `.ssh` / `.npmrc` / `.env`,
 * but it does not point at them (2.6.6: the JS regex literal `/.*\/` inside a
 * `tsx -e "…"` code argument was read as a path component `.*` → "secret dir
 * .ssh/"). A literal secret name (`~/.ssh`, `.ss*`, `*rc`) still matches.
 */
const NAMELESS_WILDCARD = /^[*?.]*[*?][*?.]*$/;
/** Well-known ssh private key / auth files (`id_rsa`, `id_ed25519*`, `authorized_keys`), glob-aware. */
const SSH_KEY_NAME = /^(id_[*?a-z0-9_]*|authorized_keys\*?)$/i;

function compMatches(comp: string, name: string, mode: GlobMode = 'shell'): boolean {
  if (comp === name) return true;
  if (/[*?]/.test(comp)) {
    if (name.startsWith('.') && NAMELESS_WILDCARD.test(comp)) return false;
    if (mode === 'shell' && name.startsWith('.') && !comp.startsWith('.')) return false;
    try { return globRe(comp).test(name); } catch { return true; }
  }
  if (comp.includes('{')) return comp.includes(name); // brace expansion: {a,.npmrc}
  return false;
}

/**
 * Why `raw` (one operand) is a sensitive path, or null.
 * `mode` 'find' = `raw` is a find -name/-path pattern: its LAST component
 * (the name find tests) matches dot-names too. Earlier components keep shell
 * rules, so a leading `*\/` in `-path '*\/.claude/x'` still does not name `.ssh`.
 */
export function sensitivePathReason(raw: string, home: string = homedir(), mode: GlobMode = 'shell'): string | null {
  let p = raw.trim();
  if (!p) return null;
  p = p.replace(/^(?:\$\{HOME\}|\$HOME)(?=\/|$)/, home);
  if (p === '~' || p.startsWith('~/')) p = home + p.slice(1);
  p = p.replace(/\/+$/, '');
  const comps = p.split('/').filter((c) => c !== '' && c !== '.');
  if (!comps.length) return null;
  const last = comps.length - 1;
  const base = comps[last];
  /** Match comps[i] against `name` with the mode that applies to that position. */
  // A pure-wildcard last component (`-path 'x/*'`, `-name '*'`) names nothing in
  // particular; letting it match every dot-name would flag every find as .npmrc.
  const lastMode: GlobMode = PURE_WILDCARD.test(base) ? 'shell' : mode;
  const at = (i: number, name: string) => compMatches(comps[i], name, i === last ? lastMode : 'shell');

  if (p.startsWith('/') && SYSTEM_SECRETS.some((s) => p === s || p.startsWith(s + '/'))) return `system secret ${p}`;
  for (const f of SECRET_FILES) if (at(last, f)) return `secret file ${f}`;
  for (let i = 0; i < comps.length; i++) for (const d of SECRET_DIRS) if (at(i, d)) return `secret dir ${d}/`;
  // A nameless dot-wildcard dir does not name .ssh, but an ssh key file under
  // it does: `~/.*/id_rsa` still reaches ~/.ssh/id_rsa.
  for (let i = 0; i + 1 < comps.length; i++) {
    if (NAMELESS_WILDCARD.test(comps[i]) && SSH_KEY_NAME.test(comps[i + 1])) return `secret dir .ssh/ (${comps[i + 1]})`;
  }
  for (let i = 0; i + 1 < comps.length; i++) {
    // `~/.config/*` lists every app's config — only a literal-bearing gh component points at gh/.
    if (at(i, '.config') && !PURE_WILDCARD.test(comps[i + 1]) && at(i + 1, 'gh')) return 'secret dir .config/gh/';
    // QA MED1 (1002): well-known credential files named by their parent dir
    if (at(i, '.docker') && at(i + 1, 'config.json')) return 'secret file .docker/config.json';
    if (at(i, '.kube') && at(i + 1, 'config')) return 'secret file .kube/config';
  }
  // QA MED1 (1002): a file inside secret*/secrets/credential* directories (the
  // file name itself may be innocent: secrets/prod.yaml) — code/docs excepted,
  // same as for file names.
  const secretDir = comps.slice(0, -1).find((c) => /^(secret|credential)/i.test(c));
  if (secretDir && !SOURCE_EXT.test(base)) return `secret dir ${secretDir}/`;
  const ist = comps.findIndex((_, i) => at(i, '.ist'));
  if (ist >= 0) {
    // A glob component counts only when its literal text carries the credential
    // word (`cred*`, `*tok*.json`, `au*`): `escalations/*` and `sessions/*.json`
    // could match `auth` / `token.json` but do not point at them.
    const istGlobHit = (c: string) => {
      if (!/[*?]/.test(c)) return false;
      // literal letters outside the extension: `*.json` → '' (names nothing), `cred*` → 'cred'
      const lit = c.replace(/\.[A-Za-z0-9]+$/, '').replace(/[^A-Za-z]/g, '');
      return lit.length > 0 && ['credentials.json', 'token.json', 'auth'].some((x) => compMatches(c, x));
    };
    const hit = comps.slice(ist + 1).find((c) => /^credentials/i.test(c) || /token/i.test(c) || /^auth/i.test(c) || istGlobHit(c));
    if (hit) return `IST credential ~/.ist/…/${hit}`;
  }
  if (KEY_EXT.test(base)) return `key file ${base}`;
  if (ENV_FILE.test(base) && !ENV_EXAMPLE.test(base)) return `env file ${base}`;
  if (/[*?]/.test(base) && at(last, '.env')) return `env file ${base}`;
  const pathLike = p.includes('/') || base.includes('.') || raw.startsWith('~');
  if (pathLike && SECRET_WORD.test(base) && !SOURCE_EXT.test(base)) return `credential-like file ${base}`;
  return null;
}

/** Commands whose first operand is a pattern / program / data, not a path. */
const PATTERN_FIRST = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'sed', 'awk', 'gawk', 'mawk', 'perl', 'jq', 'yq']);
const DATA_ONLY = new Set(['echo', 'printf', 'git', 'smon', 'isesh', 'skit', 'imessenger']);
/** Options of PATTERN_FIRST tools that carry the pattern/program (their value is not a path). */
const PATTERN_OPTS = /^(-e|--regexp|--expression|-E|-p|--program)$/;
/** Options of PATTERN_FIRST tools whose value is a FILE that is read. */
const FILE_OPTS = /^(-f|--file)$/;

/** find primaries whose value is a find-pattern (matches dot-names), not a shell glob. */
const FIND_PATTERN_OPTS = /^-(name|iname|path|ipath|wholename|iwholename|lname|ilname)$/;

interface Operand { op: string; mode: GlobMode }

function operandCandidates(words: string[]): Operand[] {
  const w = effectiveWords(words);
  if (!w.length) return [];
  const prog = programOf(w);
  const args = w.slice(1);
  // Redirect targets from ALL words (QA HIGH 1002: `cat -n<.env`, `<.env cat`).
  const shell = (op: string): Operand => ({ op, mode: 'shell' });
  const out: Operand[] = redirectTargets(words).map(shell);
  if (DATA_ONLY.has(prog)) return out; // echo/printf data, git/smon/… subcommand args
  let patternGiven = false;
  let skippedPattern = false;
  let endOpts = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^\d*<<</.test(a)) { if (/^\d*<<<$/.test(a)) i++; continue; } // here-string data
    if (/^(\d*|&)(>>|>\||>|<>|<)/.test(a)) { if (/^(\d*|&)(>>|>\||>|<>|<)(&?)$/.test(a)) i++; continue; }
    if (!endOpts && a === '--') { endOpts = true; continue; }
    if (!endOpts && a.startsWith('-') && a.length > 1) {
      // find -name '*rc' matches .npmrc (fnmatch, no FNM_PERIOD) — keep that mode.
      if (prog === 'find' && FIND_PATTERN_OPTS.test(a)) {
        if (args[i + 1] !== undefined) out.push({ op: args[i + 1], mode: 'find' });
        i++;
        continue;
      }
      if (PATTERN_FIRST.has(prog)) {
        // QA MED1 (1002): -f/--file FILE is a path that is READ (grep -f ~/.npmrc,
        // awk -f prog, sed -f script) — check it; -e PATTERN is data.
        if (FILE_OPTS.test(a)) { patternGiven = true; if (args[i + 1] !== undefined) out.push(shell(args[i + 1])); i++; continue; }
        const glued = /^(?:-f(.+)|--file=(.+))$/.exec(a);
        if (glued) { patternGiven = true; out.push(shell(glued[1] ?? glued[2])); continue; }
        if (PATTERN_OPTS.test(a)) { patternGiven = true; i++; continue; }
        if (/^--(regexp|expression)=/.test(a)) { patternGiven = true; continue; }
      }
      const eq = a.indexOf('=');
      if (eq > 0) out.push(shell(a.slice(eq + 1)));
      continue;
    }
    if (PATTERN_FIRST.has(prog) && !patternGiven && !skippedPattern) { skippedPattern = true; continue; }
    const kv = /^[A-Za-z_]+=(.+)$/.exec(a); // dd if=… / key=value
    out.push(shell(kv ? kv[1] : a));
  }
  return out;
}

/**
 * First sensitive path operand in a bash command (all simple commands and any
 * `$( … )` code), or null. Heredoc bodies are data and are not inspected.
 */
export function findSensitivePath(command: string, home: string = homedir(), depth = 0): string | null {
  if (!command || depth > 4) return null;
  const parsed = parseShell(command);
  for (const c of parsed.commands) {
    for (const { op, mode } of operandCandidates(c.words)) {
      const r = sensitivePathReason(op, home, mode);
      if (r) return `${r} (${op})`;
    }
  }
  for (const code of parsed.nested) {
    const r = findSensitivePath(code, home, depth + 1);
    if (r) return r;
  }
  return null;
}
