import { homedir } from 'node:os'
import {
  joinFor,
  resolveUserSettingsPath,
  SERVER_DATA_FOLDER,
  variantDirName,
  type VSCodeVariant,
} from './paths.js'
import { findServerDataDir, findServerDataDirInEnv, readProcessAncestry } from './ancestry.js'

/**
 * Where a settings file lives relative to the VS Code instance whose terminal we
 * are running in.
 *
 * - `desktop-user`  — local desktop app, `<config>/<Variant>/User/settings.json`
 * - `portable-user` — portable install (`VSCODE_PORTABLE`), `<portable>/user-data/User`
 * - `flatpak-user`  — Linux Flatpak sandbox, `~/.var/app/<id>/config/<Variant>/User`
 * - `server-machine`— remote / serve-web / WSL / container: the server-side
 *   `<server-data-dir>/data/Machine/settings.json`. The client's User settings
 *   live on another machine and are not reachable from here.
 */
export type SettingsTargetKind = 'desktop-user' | 'portable-user' | 'flatpak-user' | 'server-machine'

/** How the VS Code instance hosting this terminal was classified. */
export type VSCodeHostKind =
  | 'desktop'
  | 'remote-ssh'
  | 'wsl'
  | 'container'
  | 'codespaces'
  | 'serve-web'
  | 'server'

export interface SettingsTarget {
  kind: SettingsTargetKind
  scope: 'User' | 'Machine'
  variant: VSCodeVariant
  /** Absolute settings.json path. */
  path: string
  /**
   * True when VS Code only reads this file at (server) start, so a write is not
   * live until restart (serve-web). Desktop and Remote windows hot-reload.
   */
  requiresRestart: boolean
}

export interface VSCodeDetection {
  /** True when this process runs inside a VS Code (or fork) integrated terminal. */
  inVSCode: boolean
  host?: VSCodeHostKind
  variant?: VSCodeVariant
  /** Writable targets (usually one). Empty when nothing safe to write. */
  targets: SettingsTarget[]
  /** Human-readable hints (e.g. "client User settings are on another machine"). */
  notes: string[]
  /** The signal(s) the decision was based on — for diagnostics. */
  signals: string[]
}

export interface DetectOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  home?: string
}

/** Path fragment like `/.vscode-server/` or `\.cursor-server-insiders\` (server data root). */
const SERVER_ROOT_RE = /^(.*?[\\/](\.(?:vscode|vscodium|cursor|windsurf)-server(?:-insiders)?|\.vscode-remote))(?:[\\/]|$)/i

const SERVER_FOLDER_TO_VARIANT: Record<string, VSCodeVariant> = Object.fromEntries(
  Object.entries(SERVER_DATA_FOLDER).map(([v, f]) => [f.toLowerCase(), v as VSCodeVariant]),
)

/** Guess the product variant from install/server paths and version strings. */
export function detectVariant(env: NodeJS.ProcessEnv): VSCodeVariant {
  const hay = [
    env.VSCODE_GIT_ASKPASS_NODE,
    env.VSCODE_GIT_ASKPASS_MAIN,
    env.GIT_ASKPASS,
    env.VSCODE_AGENT_FOLDER,
    env.VSCODE_PORTABLE,
  ]
    .filter(Boolean)
    .join('|')
    .toLowerCase()
  const insider = /insider/.test(hay) || /-insider$/i.test(env.TERM_PROGRAM_VERSION ?? '')
  if (env.CURSOR_TRACE_ID || /cursor/.test(hay)) return 'cursor'
  if (/windsurf/.test(hay)) return 'windsurf'
  if (/vscodium/.test(hay)) return insider ? 'vscodium-insiders' : 'vscodium'
  return insider ? 'code-insiders' : 'code'
}

/** Find the server data root (`…/.vscode-server`) in the server's own askpass/node paths. */
function serverRootFromPaths(env: NodeJS.ProcessEnv): string | undefined {
  for (const p of [env.VSCODE_GIT_ASKPASS_NODE, env.VSCODE_GIT_ASKPASS_MAIN, env.GIT_ASKPASS]) {
    if (!p) continue
    const m = SERVER_ROOT_RE.exec(p)
    if (m) return m[1]
  }
  return undefined
}

function isServeWeb(env: NodeJS.ProcessEnv): boolean {
  return [env.VSCODE_GIT_ASKPASS_NODE, env.VSCODE_GIT_ASKPASS_MAIN, env.GIT_ASKPASS].some(
    (p) => !!p && /serve-web/i.test(p),
  )
}

/**
 * Detect whether we run inside a VS Code integrated terminal and which
 * settings.json would control `terminal.integrated.*` for it.
 *
 * Only `TERM_PROGRAM=vscode` counts as "inside VS Code" — inside tmux (or any
 * other multiplexer) VS Code env vars may be stale leftovers, so we do nothing.
 *
 * Classification (first match wins):
 * 1. `VSCODE_AGENT_FOLDER` or a server data root in the askpass path → server
 *    (`<root>/data/Machine`). Kind: wsl / container / codespaces / serve-web /
 *    remote-ssh by the remaining env signals.
 * 2. WSL (`WSL_DISTRO_NAME`) → Remote-WSL default `~/.vscode-server/data/Machine`.
 *    Never the Linux `~/.config/Code` path: the Windows-side app does not read it.
 * 3. Codespaces → `~/.vscode-remote/data/Machine`; Dev Containers → `~/.vscode-server`.
 * 4. serve-web without a known data dir → no target (would be a guess), note only.
 * 5. `VSCODE_IPC_HOOK_CLI` + `SSH_CONNECTION` → Remote-SSH default server folder.
 * 6. Otherwise desktop: portable / flatpak / standard per-OS User path.
 */
export function detectVSCodeTargets(opts: DetectOptions = {}): VSCodeDetection {
  const env = opts.env ?? process.env
  const platform = opts.platform ?? process.platform
  const home = opts.home ?? homedir()
  const join = joinFor(platform)
  const signals: string[] = []
  const notes: string[] = []

  if (env.TERM_PROGRAM !== 'vscode') {
    return { inVSCode: false, targets: [], notes, signals: [`TERM_PROGRAM=${env.TERM_PROGRAM ?? ''}`] }
  }
  signals.push('TERM_PROGRAM=vscode')

  const isWsl = !!env.WSL_DISTRO_NAME && platform === 'linux'
  const isCodespaces = env.CODESPACES === 'true'
  const isContainer = !!env.REMOTE_CONTAINERS || !!env.REMOTE_CONTAINERS_IPC
  const serveWeb = isServeWeb(env)

  const machine = (root: string, host: VSCodeHostKind, variant: VSCodeVariant): VSCodeDetection => {
    if (host !== 'desktop') {
      notes.push(
        'client-side User settings live on the machine running the VS Code UI and are not changed; the server Machine settings apply to this window',
      )
    }
    const requiresRestart = host === 'serve-web'
    if (requiresRestart) notes.push('serve-web reads settings at server start: restart the server to apply')
    return {
      inVSCode: true,
      host,
      variant,
      targets: [
        {
          kind: 'server-machine',
          scope: 'Machine',
          variant,
          path: join(root, 'data', 'Machine', 'settings.json'),
          requiresRestart,
        },
      ],
      notes,
      signals,
    }
  }

  const serverHost = (): VSCodeHostKind =>
    isWsl ? 'wsl' : isCodespaces ? 'codespaces' : isContainer ? 'container' : serveWeb ? 'serve-web' : env.SSH_CONNECTION ? 'remote-ssh' : 'server'

  // 1. Explicit server data dir, or server root visible in the server's own paths.
  if (env.VSCODE_AGENT_FOLDER) {
    signals.push('VSCODE_AGENT_FOLDER')
    return machine(env.VSCODE_AGENT_FOLDER, serverHost(), detectVariant(env))
  }
  const root = serverRootFromPaths(env)
  if (root) {
    signals.push(`server-root:${root}`)
    const folder = root.split(/[\\/]/).pop()!.toLowerCase()
    const variant = SERVER_FOLDER_TO_VARIANT[folder] ?? detectVariant(env)
    return machine(root, serverHost(), variant)
  }

  const variant = detectVariant(env)
  const defaultServerRoot = (v: VSCodeVariant) => join(home, SERVER_DATA_FOLDER[v])

  // 2. WSL: never the Linux desktop path.
  if (isWsl) {
    signals.push(`WSL_DISTRO_NAME=${env.WSL_DISTRO_NAME}`)
    return machine(defaultServerRoot(variant), 'wsl', variant)
  }
  // 3. Codespaces / Dev Containers.
  if (isCodespaces) {
    signals.push('CODESPACES')
    return machine(join(home, '.vscode-remote'), 'codespaces', variant)
  }
  if (isContainer) {
    signals.push('REMOTE_CONTAINERS')
    return machine(defaultServerRoot(variant), 'container', variant)
  }
  // 4. serve-web with an unknown --server-data-dir: do not guess.
  if (serveWeb) {
    signals.push('serve-web')
    notes.push(
      'serve-web data dir unknown (set VSCODE_AGENT_FOLDER to <server-data-dir>, or add the setting to <server-data-dir>/data/Machine/settings.json and restart)',
    )
    return { inVSCode: true, host: 'serve-web', variant, targets: [], notes, signals }
  }
  // 5. Remote-SSH without askpass paths.
  if (env.VSCODE_IPC_HOOK_CLI && env.SSH_CONNECTION) {
    signals.push('VSCODE_IPC_HOOK_CLI+SSH_CONNECTION')
    return machine(defaultServerRoot(variant), 'remote-ssh', variant)
  }

  // 6. Desktop.
  const dirName = variantDirName(variant)
  let target: SettingsTarget
  if (env.VSCODE_PORTABLE) {
    signals.push('VSCODE_PORTABLE')
    target = {
      kind: 'portable-user',
      scope: 'User',
      variant,
      path: join(env.VSCODE_PORTABLE, 'user-data', 'User', 'settings.json'),
      requiresRestart: false,
    }
  } else if (platform === 'linux' && env.FLATPAK_ID) {
    signals.push(`FLATPAK_ID=${env.FLATPAK_ID}`)
    target = {
      kind: 'flatpak-user',
      scope: 'User',
      variant,
      path: join(home, '.var', 'app', env.FLATPAK_ID, 'config', dirName, 'User', 'settings.json'),
      requiresRestart: false,
    }
  } else {
    target = {
      kind: 'desktop-user',
      scope: 'User',
      variant,
      path: resolveUserSettingsPath({ variant, platform, home, env }),
      requiresRestart: false,
    }
  }
  return { inVSCode: true, host: 'desktop', variant, targets: [target], notes, signals }
}

export interface DetectAsyncOptions extends DetectOptions {
  /** Ancestor command lines, nearest first (tests). Default: {@link readProcessAncestry}. */
  ancestry?: () => Promise<string[]>
  /** Bound for the default ancestry read. */
  ancestryTimeoutMs?: number
}

/**
 * {@link detectVSCodeTargets} plus serve-web data-dir discovery: when serve-web is
 * detected but its env names no data dir, walk the process ancestry for
 * `--server-data-dir` (or the ptyHost's `--logsPath`) and target
 * `<dir>/data/Machine/settings.json` (`requiresRestart: true`). Not found → the
 * synchronous result (no target + note). Never throws.
 */
export async function detectVSCodeTargetsAsync(opts: DetectAsyncOptions = {}): Promise<VSCodeDetection> {
  const d = detectVSCodeTargets(opts)
  if (!d.inVSCode || d.host !== 'serve-web' || d.targets.length > 0) return d
  // 1) free: a server-side path leaked into env by an extension.
  let dir = findServerDataDirInEnv(opts.env ?? process.env)
  let via = 'env'
  // 2) process ancestry (spawns on mac/Windows; bounded, never throws).
  if (!dir) {
    let cmdlines: string[] = []
    try {
      cmdlines = opts.ancestry
        ? await opts.ancestry()
        : await readProcessAncestry({ platform: opts.platform, timeoutMs: opts.ancestryTimeoutMs })
    } catch {
      cmdlines = []
    }
    dir = findServerDataDir(cmdlines)
    via = 'ancestry'
  }
  if (!dir) return d
  const join = joinFor(opts.platform ?? process.platform)
  const variant = d.variant ?? 'code'
  return {
    inVSCode: true,
    host: 'serve-web',
    variant,
    targets: [
      {
        kind: 'server-machine',
        scope: 'Machine',
        variant,
        path: join(dir, 'data', 'Machine', 'settings.json'),
        requiresRestart: true,
      },
    ],
    notes: ['serve-web reads settings at server start: restart the server to apply'],
    signals: [...d.signals, `${via}:server-data-dir=${dir}`],
  }
}
