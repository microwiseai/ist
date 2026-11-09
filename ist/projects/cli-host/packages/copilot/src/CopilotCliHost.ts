import * as fs from 'node:fs'
import * as path from 'node:path'
import { BaseCliHost } from '@ist/cli-host-core'
import type { BuildCommandOptions, CliFeature, DisplayConfig } from '@ist/cli-host-core'

export interface CopilotCliHostOptions {
  /** Platform to build argv for. Default: process.platform. Injectable for tests. */
  platform?: NodeJS.Platform
  /** Environment for win32 install lookup. Default: process.env. */
  env?: NodeJS.ProcessEnv
  /** File-existence probe for win32 install lookup. Default: fs.existsSync. */
  fileExists?: (p: string) => boolean
  /** node executable used on win32 to run npm-loader.js. Default: process.execPath. */
  nodePath?: string
}

/** Relative path of the npm package entry under a global npm prefix (win32 layout). */
const LOADER_REL = ['node_modules', '@github', 'copilot', 'npm-loader.js']

/**
 * win32: locate the npm-installed Copilot CLI entry (`<prefix>\node_modules\@github\copilot\npm-loader.js`).
 *
 * Candidate prefixes, in order: `npm_config_prefix`, `%APPDATA%\npm` (default global prefix),
 * the running node's dir (nvm-windows / custom prefix), then every PATH dir EXCEPT the
 * VS Code `copilot-shim` launcher dir (npm puts `copilot.cmd` right next to `node_modules`).
 * Returns undefined when not found.
 */
export function findCopilotNpmLoaderWin32(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (p: string) => boolean = (p) => fs.existsSync(p),
  nodePath: string = process.execPath
): string | undefined {
  const candidates: string[] = []
  if (env.npm_config_prefix) candidates.push(env.npm_config_prefix)
  if (env.APPDATA) candidates.push(path.win32.join(env.APPDATA, 'npm'))
  if (nodePath) candidates.push(path.win32.dirname(nodePath))
  for (const dir of (env.PATH ?? env.Path ?? '').split(';')) {
    if (dir && !/[\\/]copilot-shim[\\/]?$/i.test(dir)) candidates.push(dir)
  }
  const seen = new Set<string>()
  for (const prefix of candidates) {
    const key = prefix.toLowerCase().replace(/[\\/]+$/, '')
    if (seen.has(key)) continue
    seen.add(key)
    const loader = path.win32.join(prefix, ...LOADER_REL)
    if (fileExists(loader)) return loader
  }
  return undefined
}

/**
 * GitHub Copilot CLI host (`@github/copilot`, verified v1.0.76) — launch + display.
 *
 * Moved verbatim from `@ist/adapters-copilot` 0.1.2 `CopilotAdapter` (launch/display
 * members only). Detection/response live in their own domains, linked by `type`.
 *
 * Supports:
 * - Session id (--session-id <uuid>: sets UUID for a new session or resumes
 *   an existing one; also -r/--resume / --continue for existing) — session-id
 * - Model selection (--model, COPILOT_MODEL)                   — model-selection
 * - MCP servers (~/.copilot/mcp-config.json, --additional-mcp-config)
 * - Hooks (~/.copilot/hooks/)
 * - Granular permissions (--allow-tool/--deny-tool kind(arg), --allow-all)
 *
 * Does NOT support:
 * - A dedicated --system-prompt flag; Copilot uses file-based custom
 *   instructions (AGENTS.md / ~/.copilot/copilot-instructions.md), so
 *   'system-prompt' is intentionally omitted (plan §1.3).
 *
 * Session logs: ~/.copilot/session-state/<id>/events.jsonl (+ session-store.db).
 *
 * win32 launch (0.1.1): {@link buildArgs} runs the npm install directly —
 * `[node, <prefix>\node_modules\@github\copilot\npm-loader.js, ...]` — instead of bare
 * `copilot`. The backend resolves bare names `.exe` > `.cmd`, so `copilot` picked VS Code's
 * `copilot-shim\copilot.exe`, which re-enters `cmd.exe` → `copilot.cmd` → node (4 processes,
 * bypasses the backend's `.cmd` metachar check, and depends on VS Code being installed).
 * Falls back to bare `copilot` when no npm install is found. (win-copilot-poc §3)
 */
export class CopilotCliHost extends BaseCliHost {
  readonly type = 'copilot'
  readonly displayName = 'GitHub Copilot'
  readonly command = 'copilot'

  protected readonly displayConfig: DisplayConfig = {
    icon: '❖',
    statusBarColor: 'cyan',
    statusBarLabel: 'Copilot'
  }

  protected readonly supportedFeatures: CliFeature[] = [
    'session-id',      // -r/--resume, --continue, --session-id
    'model-selection', // --model / COPILOT_MODEL
    'mcp',             // mcp-config.json / --additional-mcp-config / github-mcp-server
    'hooks',           // ~/.copilot/hooks/
    'permissions'      // --allow-tool/--deny-tool/--allow-all
    // Note: 'system-prompt' NOT supported — use AGENTS.md / copilot-instructions.md
  ]

  private readonly platform: NodeJS.Platform
  private readonly env: NodeJS.ProcessEnv
  private readonly fileExists: (p: string) => boolean
  private readonly nodePath: string

  constructor(options: CopilotCliHostOptions = {}) {
    super()
    this.platform = options.platform ?? process.platform
    this.env = options.env ?? process.env
    this.fileExists = options.fileExists ?? ((p) => fs.existsSync(p))
    this.nodePath = options.nodePath ?? process.execPath
  }

  getSessionIdArg(): string | undefined {
    return '--session-id'
  }

  /**
   * argv prefix that launches the CLI: `['copilot']`, or on win32 with an npm install
   * found `[node, npm-loader.js]`.
   */
  resolveLaunchPrefix(): string[] {
    if (this.platform !== 'win32') return [this.command]
    const loader = findCopilotNpmLoaderWin32(this.env, this.fileExists, this.nodePath)
    return loader ? [this.nodePath, loader] : [this.command]
  }

  /** Raw argv (see ICliHost). Same tail as the base: --session-id + extraArgs. */
  buildArgs(options: BuildCommandOptions): string[] {
    const argv: string[] = [...this.resolveLaunchPrefix(), ...this.defaultArgs]
    if (options.sessionId) {
      argv.push('--session-id', options.sessionId)
    }
    if (options.extraArgs) {
      argv.push(...options.extraArgs)
    }
    return argv
  }

  buildCommand(options: BuildCommandOptions): string {
    const args: string[] = [this.command, ...this.defaultArgs]

    // Session id: --session-id <uuid> sets the UUID for a NEW session (or
    // resumes an existing one). loggable-core generates a fresh UUID for new
    // sessions, so --resume (existing-only) would reject it and exit.
    if (options.sessionId) {
      args.push('--session-id', options.sessionId)
    }

    // Model selection: BuildCommandOptions has no `model` field yet, so read it
    // via a forward-compat optional cast. Callers may alternatively pass
    // '--model <m>' through extraArgs.
    const model = (options as BuildCommandOptions & { model?: string }).model
    if (model) {
      args.push('--model', model)
    }

    if (options.extraArgs) {
      args.push(...options.extraArgs)
    }

    return args.join(' ')
  }
}
