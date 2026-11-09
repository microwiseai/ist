/**
 * cliAdapter — CLI-specific knowledge the gate needs, injected (owner decision
 * 2026-10-09 "decision-cli-adapter-paths-1009"). Shared smon code names no CLI's
 * config locations; the session's CLI adapter does, chosen by ctx.cli.
 *
 *   permissionConfigPaths(ctx)  the CLI's OWN permission configuration (e.g. for
 *       Claude Code: ~/.claude/settings*.json, <repo>/.claude/settings*.json).
 *       A session writing / editing these is BLOCKED like rules-guard (a passbook
 *       pass can never approve it); reading them is allowed.
 *
 * Credentials (.ssh / .aws / .gnupg / .npmrc …) stay in the shared code.
 * Pure: matching only; the adapter supplies the patterns.
 */
import { posix } from 'path'

export interface CliAdapterContext {
  home: string
  /** Session working directory / repo checkout, when known. */
  cwd?: string
  workspace?: string
}

export interface CliPermissionAdapter {
  /** CLI type this adapter serves (`claude`, `codex`, …). */
  readonly cli: string
  /**
   * Absolute paths or globs of the CLI's own permission configuration.
   * `*` = one path component part, `**` = any number of components.
   * A pattern starting with `**​/` also matches a RELATIVE path (cwd unknown).
   */
  permissionConfigPaths(ctx: CliAdapterContext): string[]
}

function globToRe(pattern: string): RegExp {
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '*' && pattern[i + 1] === '*') {
      // `**/` = zero or more components
      if (pattern[i + 2] === '/') { re += '(?:.*/)?'; i += 2 } else { re += '.*'; i++ }
    } else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

/**
 * The matching permission-config pattern for `path`, or null. `path` is
 * absolute (normalized) or, when the cwd is unknown, relative — then only
 * `**​/…` patterns can match it.
 */
export function permissionConfigMatch(path: string, patterns: string[]): string | null {
  const p = posix.normalize(path)
  const abs = p.startsWith('/')
  for (const pat of patterns) {
    if (abs) {
      if (pat.startsWith('/') && globToRe(pat).test(p)) return pat
      if (pat.startsWith('**/') && globToRe(pat).test(p.slice(1))) return pat
    } else if (pat.startsWith('**/') && globToRe(pat).test(p.replace(/^\.\//, ''))) {
      return pat
    }
  }
  return null
}

/**
 * FALLBACK used while smon-cli does not inject the session's adapter yet
 * (smon-mgr, pre-0.6.1): without it, `<repo>/.claude/settings*.json` writes
 * would get the ordinary judgment = a protection regression. Owner decision:
 * a session must not write its own CLI permission config; reads are allowed.
 * Remove once the adapters package provides getPermissionConfigPaths (§15).
 */
export const DEFAULT_CLI_ADAPTER: CliPermissionAdapter = {
  cli: 'claude',
  permissionConfigPaths: ({ home }) => [
    `${home}/.claude/settings.json`,
    `${home}/.claude/settings.local.json`,
    '**/.claude/settings.json',
    '**/.claude/settings.local.json',
  ],
}

/**
 * A checker for one session: `(path) → label | null`. Relative paths resolve
 * against ctx.cwd when known. The label names the REAL path (owner: the
 * reason must show the actual path, not a category guess).
 */
export function permissionConfigChecker(
  adapter: CliPermissionAdapter | undefined,
  ctx: CliAdapterContext,
): ((path: string, cwd?: string) => string | null) | undefined {
  if (!adapter) return undefined
  let patterns: string[]
  try { patterns = adapter.permissionConfigPaths(ctx) } catch { return undefined }
  if (!patterns.length) return undefined
  return (raw: string, cwd?: string) => {
    let p = raw.trim()
    if (!p) return null
    if (p === '~' || p.startsWith('~/')) p = ctx.home + p.slice(1)
    p = p.replace(/^\$\{?HOME\}?(?=\/|$)/, ctx.home)
    const base = cwd ?? ctx.cwd
    if (!p.startsWith('/') && base) p = posix.join(base, p)
    const hit = permissionConfigMatch(p, patterns)
    return hit ? `cli-permission-config(${adapter.cli}): ${posix.normalize(p)}` : null
  }
}
