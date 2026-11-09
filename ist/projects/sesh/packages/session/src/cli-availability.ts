/**
 * cli-availability.ts — "is this AI CLI launchable?" for `isesh start` (pre-launch check + fallback).
 *
 * The adapter decides WHICH executable it launches, so the check asks the adapter first instead of
 * looking only for the bare `command` on PATH. Example: agy on win32 is installed to
 * `%LOCALAPPDATA%\agy\bin\agy.exe`, which an already-running terminal's PATH may not include; the
 * adapter (cli-host-agy `resolveExecutable()`) falls back to that path and so does the launch argv,
 * so a PATH-only check would wrongly refuse a launchable CLI.
 *
 * Executable resolution order (all optional, duck-typed — no adapters-core version requirement):
 *   (a) adapter.resolveLaunchPrefix(): string[]  → prefix[0]  (standard, adapters-core 0.4.5 /
 *       cli-host-core 0.1.1)
 *   (b) adapter.resolveExecutable(): string                   (cli-host-agy 0.1.1 / adapters-agy 0.1.3)
 *   (c) adapter.command                                       (every adapter)
 * A method that throws or returns nothing usable falls through to the next step.
 *
 * Check: an absolute path must exist on disk; a relative path (contains `/` or `\`) must exist
 * relative to the cwd; a bare name must be found by `which` (`where` on win32), run as argv (no
 * shell). Not found → not available (the caller keeps its "not installed or not in PATH" error,
 * naming the executable actually checked).
 *
 * Note: when resolveLaunchPrefix()[0] is an interpreter (node, cmd.exe) this proves only that the
 * interpreter exists, not the CLI script — same semantics as loggable-core's start preflight
 * (cli-preflight.ts), which runs again inside LoggableSession.start().
 */
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';

/** The adapter members this check reads. Every member is optional. */
export interface LaunchResolvableAdapter {
  command?: string;
  resolveLaunchPrefix?: () => unknown;
  resolveExecutable?: () => unknown;
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

/**
 * The executable the adapter will launch, following (a) → (b) → (c). `fallback` (the CLI type name)
 * is used when there is no adapter or it has no usable `command`.
 */
export function resolveAdapterExecutable(
  adapter: LaunchResolvableAdapter | null | undefined,
  fallback: string
): string {
  if (!adapter) return fallback;
  if (typeof adapter.resolveLaunchPrefix === 'function') {
    try {
      const prefix = adapter.resolveLaunchPrefix();
      const first = Array.isArray(prefix) ? nonEmptyString(prefix[0]) : undefined;
      if (first) return first;
    } catch {
      /* fall through */
    }
  }
  if (typeof adapter.resolveExecutable === 'function') {
    try {
      const exe = nonEmptyString(adapter.resolveExecutable());
      if (exe) return exe;
    } catch {
      /* fall through */
    }
  }
  return nonEmptyString(adapter.command) ?? fallback;
}

/** An absolute path on either POSIX or win32 (`C:\…`, `\\server\…`). */
function isAbsoluteExecutable(p: string): boolean {
  return path.posix.isAbsolute(p) || path.win32.isAbsolute(p);
}

/** Injectable for tests. */
export interface ExecutableProbeDeps {
  platform?: NodeJS.Platform;
  exists?: (p: string) => boolean;
  /** Runs `file args…` without a shell; throws when it exits non-zero (execFileSync semantics). */
  run?: (file: string, args: string[]) => void;
  /** Base for relative paths (default process.cwd()). */
  cwd?: string;
}

/** A path with a directory part but not absolute (`./x`, `bin\agy.exe`). */
function isRelativePath(p: string): boolean {
  return /[\\/]/.test(p);
}

/** True when `exe` is launchable: absolute/relative path → exists on disk; bare name → which/where. */
export function isExecutableAvailable(exe: string, deps: ExecutableProbeDeps = {}): boolean {
  const exists = deps.exists ?? ((p: string) => fs.existsSync(p));
  const platform = deps.platform ?? process.platform;
  const probePath = (p: string): boolean => {
    try {
      return exists(p);
    } catch {
      return false;
    }
  };
  if (isAbsoluteExecutable(exe)) return probePath(exe);
  if (isRelativePath(exe)) {
    const pathApi = platform === 'win32' ? path.win32 : path.posix;
    return probePath(pathApi.resolve(deps.cwd ?? process.cwd(), exe));
  }
  const run =
    deps.run ?? ((file: string, args: string[]) => void execFileSync(file, args, { stdio: 'ignore', windowsHide: true }));
  try {
    // win32 has no POSIX `which`; use `where` there (mirrors LoggableSession preflight).
    run(platform === 'win32' ? 'where' : 'which', [exe]);
    return true;
  } catch {
    return false;
  }
}

/** Result of {@link checkCliAvailability}: `checked` is the executable that was probed. */
export interface CliAvailability {
  ok: boolean;
  checked: string;
}

/** Resolve the adapter's executable (a → b → c) and probe it. */
export function checkCliAvailability(
  adapter: LaunchResolvableAdapter | null | undefined,
  fallback: string,
  deps: ExecutableProbeDeps = {}
): CliAvailability {
  const checked = resolveAdapterExecutable(adapter, fallback);
  return { ok: isExecutableAvailable(checked, deps), checked };
}
