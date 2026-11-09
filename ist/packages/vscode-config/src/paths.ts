import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

/** Path joiner for the TARGET platform (so win32 paths resolve correctly in tests on POSIX). */
export function joinFor(platform: NodeJS.Platform): (...parts: string[]) => string {
  return platform === 'win32' ? win32.join : posix.join
}

/**
 * Supported VSCode application variants. Each maps to a differently-named
 * user-data directory (e.g. "Code", "Code - Insiders", "VSCodium").
 */
export type VSCodeVariant =
  | 'code'
  | 'code-insiders'
  | 'vscodium'
  | 'vscodium-insiders'
  | 'cursor'
  | 'windsurf'

/** On-disk user-data directory name per variant. */
const VARIANT_DIR: Record<VSCodeVariant, string> = {
  code: 'Code',
  'code-insiders': 'Code - Insiders',
  vscodium: 'VSCodium',
  'vscodium-insiders': 'VSCodium - Insiders',
  cursor: 'Cursor',
  windsurf: 'Windsurf',
}

/**
 * Remote/server data folder name per variant (under the remote user's home).
 * The server keeps its settings at `<folder>/data/Machine/settings.json`.
 */
export const SERVER_DATA_FOLDER: Record<VSCodeVariant, string> = {
  code: '.vscode-server',
  'code-insiders': '.vscode-server-insiders',
  vscodium: '.vscodium-server',
  'vscodium-insiders': '.vscodium-server-insiders',
  cursor: '.cursor-server',
  windsurf: '.windsurf-server',
}

/** User-data directory name per variant (e.g. `Code`, `Cursor`). */
export function variantDirName(variant: VSCodeVariant): string {
  const d = VARIANT_DIR[variant]
  if (!d) throw new Error(`Unknown VSCode variant: ${String(variant)}`)
  return d
}

export interface ResolveOptions {
  /** Which VSCode variant's settings to target. Default: `'code'`. */
  variant?: VSCodeVariant
  /**
   * Explicit settings.json path. When provided, path resolution is bypassed
   * entirely (used for tests or non-standard installs).
   */
  settingsPath?: string
  /** Override the detected platform (mainly for tests). Default: `process.platform`. */
  platform?: NodeJS.Platform
  /** Override the home directory (mainly for tests). Default: `os.homedir()`. */
  home?: string
  /** Environment lookup (for `%APPDATA%` on Windows). Default: `process.env`. */
  env?: NodeJS.ProcessEnv
}

/**
 * Resolve the absolute path to a VSCode variant's user `settings.json`.
 *
 * Layout per platform (User dir):
 *   - macOS   : ~/Library/Application Support/<Dir>/User/settings.json
 *   - Windows : %APPDATA%/<Dir>/User/settings.json
 *   - Linux/* : ~/.config/<Dir>/User/settings.json
 *
 * When `opts.settingsPath` is set it is returned verbatim.
 */
export function resolveUserSettingsPath(opts: ResolveOptions = {}): string {
  if (opts.settingsPath) return opts.settingsPath

  const variant = opts.variant ?? 'code'
  const dirName = VARIANT_DIR[variant]
  if (!dirName) {
    throw new Error(`Unknown VSCode variant: ${String(variant)}`)
  }

  const platform = opts.platform ?? process.platform
  const home = opts.home ?? homedir()
  const env = opts.env ?? process.env
  const join = joinFor(platform)

  let userDir: string
  if (platform === 'darwin') {
    userDir = join(home, 'Library', 'Application Support', dirName, 'User')
  } else if (platform === 'win32') {
    const appData = env.APPDATA ?? join(home, 'AppData', 'Roaming')
    userDir = join(appData, dirName, 'User')
  } else {
    // Linux and any other POSIX-like platform.
    const configHome = env.XDG_CONFIG_HOME ?? join(home, '.config')
    userDir = join(configHome, dirName, 'User')
  }

  return join(userDir, 'settings.json')
}
