/**
 * CLI preflight target resolution (win-dev: adapter launch prefix / resolved executable).
 *
 * Check target, first that applies (adapter methods are optional and duck-typed, so older
 * adapters-core keeps working):
 *   ① adapter.resolveLaunchPrefix?.()[0]  (adapters-core >= 0.4.5) — skipped if absent, throws,
 *      or returns an empty array / non-string head;
 *   ② adapter.resolveExecutable?.()        — used only if it returns a non-empty string
 *      (skipped if absent or throws);
 *   ③ adapter.command                      — the pre-existing behavior.
 *
 * ①/② target that is an absolute path (POSIX or win32 `C:\…`) → fs.existsSync; bare name →
 * findExecutable (PATH/PATHEXT). ③ is unchanged: findExecutable(adapter.command). Example: agy on Windows resolves to
 * %LOCALAPPDATA%\agy\bin\agy.exe, which is not on PATH.
 *
 * `checked` is the path or name actually checked, so the preflight error can name it.
 */
import * as fs from 'fs'
import * as path from 'path'
import { findExecutable } from './find-executable'

export interface PreflightAdapterLike {
  command: string
  resolveLaunchPrefix?: () => string[]
  resolveExecutable?: () => unknown
}

/** Which step produced the checked target: ① launch prefix head, ② resolveExecutable(), ③ command. */
export type CliPreflightSource = 'launchPrefix' | 'resolveExecutable' | 'command'

export interface CliPreflightResult {
  /** The CLI binary was found. */
  ok: boolean
  /** The path (absolute → existsSync) or bare name (→ PATH/PATHEXT lookup) actually checked. */
  checked: string
  /** Which resolution step produced `checked`. */
  source: CliPreflightSource
  /** How `checked` was tested: `exists` = fs.existsSync(absolute path), `path` = PATH lookup. */
  method: 'exists' | 'path'
  /** Absolute path that was found (existsSync target, or the PATH hit). Set only when ok. */
  resolvedPath?: string
  /** Human-readable failure reason. Set only when !ok. */
  reason?: string
}

/**
 * The exact error text LoggableSession.start() throws when the preflight fails. Exported so
 * consumers (e.g. sesh cli-availability) can surface the identical message.
 */
export function cliPreflightErrorMessage(result: Pick<CliPreflightResult, 'checked'>, cliType: string): string {
  return (
    `CLI binary '${result.checked}' is not installed or not in PATH.\n` +
    `Install the '${cliType}' CLI and ensure it is available in your PATH.`
  )
}

function isAbsoluteAnyPlatform(p: string): boolean {
  return path.isAbsolute(p) || path.win32.isAbsolute(p)
}

function nonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null
}

function launchPrefixHead(adapter: PreflightAdapterLike): string | null {
  const resolve = (adapter as { resolveLaunchPrefix?: unknown }).resolveLaunchPrefix
  if (typeof resolve !== 'function') return null
  try {
    const prefix = resolve.call(adapter)
    return Array.isArray(prefix) && prefix.length > 0 ? nonEmptyString(prefix[0]) : null
  } catch {
    return null
  }
}

function resolvedExecutable(adapter: PreflightAdapterLike): string | null {
  const resolve = (adapter as { resolveExecutable?: unknown }).resolveExecutable
  if (typeof resolve !== 'function') return null
  try {
    return nonEmptyString(resolve.call(adapter))
  } catch {
    return null
  }
}

/**
 * Resolve the preflight target WITHOUT checking it: ① resolveLaunchPrefix()[0] →
 * ② resolveExecutable() → ③ command.
 */
export function resolveCliPreflightTarget(adapter: PreflightAdapterLike): { target: string; source: CliPreflightSource } {
  const head = launchPrefixHead(adapter)
  if (head !== null) return { target: head, source: 'launchPrefix' }
  const exe = resolvedExecutable(adapter)
  if (exe !== null) return { target: exe, source: 'resolveExecutable' }
  return { target: adapter.command, source: 'command' }
}

/**
 * Resolve + check the CLI binary (the same check LoggableSession.start() runs before launching).
 * Never throws for a missing binary — inspect `ok` / `reason`; use cliPreflightErrorMessage()
 * for start()'s exact error text.
 */
export function checkCliPreflight(adapter: PreflightAdapterLike): CliPreflightResult {
  const { target, source } = resolveCliPreflightTarget(adapter)
  if (source !== 'command' && isAbsoluteAnyPlatform(target)) {
    const ok = fs.existsSync(target)
    return ok
      ? { ok, checked: target, source, method: 'exists', resolvedPath: target }
      : { ok, checked: target, source, method: 'exists', reason: `'${target}' does not exist` }
  }
  // ③ keeps the pre-existing check verbatim: findExecutable(adapter.command).
  const hit = findExecutable(target)
  return hit !== null
    ? { ok: true, checked: target, source, method: 'path', resolvedPath: hit }
    : { ok: false, checked: target, source, method: 'path', reason: `'${target}' not found in PATH` }
}
