/**
 * `detector-agent config` — persistent server configuration.
 *
 * Reads/writes the shared SSOT config file ~/.ist/config.json (via
 * @ist/connection-config saveConfig/loadUserConfigPublic) so the agent can be
 * pointed at server(s) once, without re-exporting DETECTION_SERVERS every run.
 *
 * Resolution priority at daemon start (highest first) — surfaced by `config get`:
 *   CLI --server  >  DETECTION_SERVERS env  >  ~/.ist/config.json  >  SSOT default
 *
 * This module is loaded on demand from index.ts (NOT on the daemon hot path).
 * All operations are offline: format-validation only, no network calls.
 */

import {
  loadUserConfigPublic,
  saveConfig,
  getMode,
  type UserConfig,
} from '@ist/connection-config'
import { getDetectionServers } from './config.js'

/** The four canonical connection modes (fail-loud whitelist — no silent fallback). */
export const VALID_MODES = ['local', 'dev-local', 'staging', 'production'] as const
export type ValidMode = (typeof VALID_MODES)[number]

/** An explicit endpoint URL usable as a primary/mirror value. */
const URL_RE = /^(https?|wss?):\/\//i

export function isUrl(token: string): boolean {
  return URL_RE.test(token)
}

export function isValidMode(token: string): token is ValidMode {
  return (VALID_MODES as readonly string[]).includes(token)
}

/** Raised for user-input errors; caller prints message + exits non-zero. */
export class ConfigCliError extends Error {}

/**
 * Validate a single server token: an explicit URL OR a known mode name.
 * Fail-loud: an unknown mode throws (never silently coerced to production).
 */
function assertServerToken(token: string, label: string): void {
  if (isUrl(token)) return
  if (isValidMode(token)) return
  throw new ConfigCliError(
    `Invalid ${label} "${token}". Expected an explicit URL ` +
      `(http/https/ws/wss) or one of: ${VALID_MODES.join(' | ')}.`,
  )
}

/** Load current config (or empty). */
function load(): UserConfig {
  return (loadUserConfigPublic() as UserConfig | null) ?? {}
}

// ── source labelling for `config get` ────────────────────────────────────────

function envDetectionServers(): string[] | null {
  const raw = process.env.DETECTION_SERVERS
  if (!raw) return null
  const urls = raw.split(',').map(s => s.trim()).filter(Boolean)
  return urls.length > 0 ? urls : null
}

// ── commands ─────────────────────────────────────────────────────────────────

function cmdGet(): number {
  const cfg = load()
  const env = envDetectionServers()
  const resolved = getDetectionServers()

  console.log('detector-agent server configuration')
  console.log('')
  console.log(`  config file : ${configPath()}`)
  console.log(`  mode        : ${cfg.mode ?? '(unset → connection-config default)'}`)
  console.log(`  mirrors     : ${cfg.mirrors && cfg.mirrors.length ? cfg.mirrors.join(', ') : '(none)'}`)
  if (cfg.overrides?.detectionApiServer) {
    console.log(`  primary override : ${cfg.overrides.detectionApiServer}`)
  }
  console.log('')

  // Effective mode label (only meaningful when not fully env-overridden).
  let mode: string
  try {
    mode = getMode()
  } catch {
    mode = '(indeterminate)'
  }

  console.log('  Resolved servers (in start order):')
  resolved.forEach((url, i) => {
    const primary = i === 0 ? ' [primary]' : ''
    let source: string
    if (env) {
      source = 'env DETECTION_SERVERS'
    } else if (i === 0) {
      source = cfg.overrides?.detectionApiServer === url
        ? 'config overrides.detectionApiServer'
        : `config mode:${mode}`
    } else {
      source = isUrl(url) ? 'config mirror (url)' : 'config mirror (mode)'
    }
    console.log(`    ${i + 1}. ${url}${primary}  (${source})`)
  })
  console.log('')
  console.log('  Priority: CLI --server > DETECTION_SERVERS env > ~/.ist/config.json > SSOT default')
  if (env) {
    console.log('  ⚠ DETECTION_SERVERS env is currently set — it OVERRIDES the config file above.')
  }
  return 0
}

function cmdSetServers(tokens: string[]): number {
  if (tokens.length === 0) {
    throw new ConfigCliError('Usage: detector-agent config set-servers <primary>[,<mirror>...]')
  }
  // Accept either one comma-joined arg or multiple args.
  const parts = tokens
    .flatMap(t => t.split(','))
    .map(s => s.trim())
    .filter(Boolean)
  if (parts.length === 0) {
    throw new ConfigCliError('No servers provided.')
  }

  const [primary, ...mirrors] = parts
  assertServerToken(primary, 'primary')
  mirrors.forEach(m => assertServerToken(m, 'mirror'))

  const cfg = load()

  if (isUrl(primary)) {
    // Explicit-URL primary: anchor a mode (for dashboard/auth login-gate) and
    // override the capture endpoint. Keep existing mode if present.
    cfg.mode = (cfg.mode as string) ?? 'production'
    cfg.overrides = { ...(cfg.overrides ?? {}), detectionApiServer: primary }
    console.warn(
      `[config] primary set to explicit URL ${primary}; ` +
        `mode "${cfg.mode}" still drives dashboard/auth (login-gate) endpoints.`,
    )
  } else {
    cfg.mode = primary
    // A mode primary uses the mode default — drop any stale URL override.
    if (cfg.overrides && 'detectionApiServer' in cfg.overrides) {
      const { detectionApiServer: _drop, ...rest } = cfg.overrides
      cfg.overrides = Object.keys(rest).length ? rest : undefined
    }
  }

  cfg.mirrors = dedup(mirrors)
  saveConfig(cfg)
  printSaved(cfg)
  return 0
}

function cmdAddMirror(tokens: string[]): number {
  const value = (tokens[0] ?? '').trim()
  if (!value) throw new ConfigCliError('Usage: detector-agent config add-mirror <url|mode>')
  assertServerToken(value, 'mirror')

  const cfg = load()
  const mirrors = dedup([...(cfg.mirrors ?? []), value])
  cfg.mirrors = mirrors
  saveConfig(cfg)
  printSaved(cfg)
  return 0
}

function cmdRemoveMirror(tokens: string[]): number {
  const value = (tokens[0] ?? '').trim()
  if (!value) throw new ConfigCliError('Usage: detector-agent config remove-mirror <url|mode>')

  const cfg = load()
  const before = cfg.mirrors ?? []
  const after = before.filter(m => m !== value)
  if (after.length === before.length) {
    console.warn(`[config] mirror "${value}" was not present; nothing removed.`)
  }
  cfg.mirrors = after
  saveConfig(cfg)
  printSaved(cfg)
  return 0
}

function cmdUseMode(tokens: string[]): number {
  const mode = (tokens[0] ?? '').trim()
  if (!mode) throw new ConfigCliError(`Usage: detector-agent config use-mode <${VALID_MODES.join('|')}>`)
  if (!isValidMode(mode)) {
    throw new ConfigCliError(
      `Invalid mode "${mode}". Expected one of: ${VALID_MODES.join(' | ')}.`,
    )
  }
  const cfg = load()
  cfg.mode = mode
  saveConfig(cfg)
  printSaved(cfg)
  return 0
}

function cmdUnset(): number {
  const cfg = load()
  // Reset agent-managed keys: mode → production default, clear mirrors, drop the
  // detectionApiServer primary override (leave any other user overrides intact).
  cfg.mode = 'production'
  cfg.mirrors = []
  if (cfg.overrides && 'detectionApiServer' in cfg.overrides) {
    const { detectionApiServer: _drop, ...rest } = cfg.overrides
    cfg.overrides = Object.keys(rest).length ? rest : undefined
  }
  saveConfig(cfg)
  console.log('[config] reset: mode=production, mirrors cleared.')
  printRestartHint()
  return 0
}

// ── helpers ──────────────────────────────────────────────────────────────────

function dedup(list: string[]): string[] {
  return [...new Set(list.map(s => s.trim()).filter(Boolean))]
}

function configPath(): string {
  return `${process.env.HOME ?? '~'}/.ist/config.json`
}

function printSaved(cfg: UserConfig): void {
  console.log('[config] saved to ' + configPath())
  console.log(`  mode    : ${cfg.mode ?? '(unset)'}`)
  console.log(`  mirrors : ${cfg.mirrors && cfg.mirrors.length ? cfg.mirrors.join(', ') : '(none)'}`)
  try {
    console.log(`  resolved: ${getDetectionServers().join(', ')}`)
  } catch {
    /* resolution needs a determinable mode; ignore for display */
  }
  printRestartHint()
}

function printRestartHint(): void {
  console.log('')
  console.log('  ↻ Restart the agent for changes to take effect: detector-agent restart')
  console.log('  ⚠ Mirror only to a healthy, low-latency endpoint (a slow mirror stretches capture cadence).')
}

function printHelp(): void {
  console.log(`Usage: detector-agent config <subcommand>

Persistent server configuration (shared SSOT: ~/.ist/config.json).

Subcommands:
  get | show                       Show current mode, mirrors, and resolved servers (+ source)
  set-servers <primary>[,<m>...]   Set primary + mirrors in one shot (URL or mode each)
  add-mirror <url|mode>            Append one mirror
  remove-mirror <url|mode>         Remove one mirror
  use-mode <${VALID_MODES.join('|')}>   Set the primary mode only
  unset | reset                    Reset mode→production and clear mirrors

Notes:
  • A value is either an explicit URL (http/https/ws/wss) or a mode name.
  • Unknown mode names are rejected (no silent fallback to production).
  • Priority: CLI --server > DETECTION_SERVERS env > config file > SSOT default.
  • Changes take effect after: detector-agent restart

Examples:
  detector-agent config set-servers production,http://165.245.181.203:3399
  detector-agent config use-mode staging
  detector-agent config add-mirror http://165.245.181.203:3399
  detector-agent config get
`)
}

/**
 * Entry point. Returns a process exit code; caller invokes process.exit.
 * @param argv args AFTER the `config` token (e.g. ['set-servers', 'prod,http://…']).
 */
export async function runConfigCommand(argv: string[]): Promise<number> {
  const sub = argv[0]
  const rest = argv.slice(1)

  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    printHelp()
    return sub ? 0 : 1
  }

  try {
    switch (sub) {
      case 'get':
      case 'show':
        return cmdGet()
      case 'set-servers':
        return cmdSetServers(rest)
      case 'add-mirror':
        return cmdAddMirror(rest)
      case 'remove-mirror':
        return cmdRemoveMirror(rest)
      case 'use-mode':
        return cmdUseMode(rest)
      case 'unset':
      case 'reset':
        return cmdUnset()
      default:
        console.error(`[config] unknown subcommand "${sub}".`)
        printHelp()
        return 1
    }
  } catch (err) {
    if (err instanceof ConfigCliError) {
      console.error(`[config] ${err.message}`)
      return 1
    }
    throw err
  }
}
