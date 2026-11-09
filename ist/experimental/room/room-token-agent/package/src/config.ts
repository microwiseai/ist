import type { AgentConfig, Provider } from './types.js'
import { hostname, userInfo } from 'node:os'

const DEFAULT_SERVER_URL = 'http://localhost:3210'
const DEFAULT_INTERVAL = 30_000
// Default scan set. `cursor` is intentionally omitted here (opt-in via --providers).
const ALL_PROVIDERS: Provider[] = ['claude', 'gemini', 'codex']
// Providers the server's schema accepts — used to validate --providers input
// (see room-token-server VALID_PROVIDERS). A `Set` for O(1) membership checks.
const KNOWN_PROVIDERS = new Set<string>(['claude', 'gemini', 'codex', 'cursor'])

export function loadConfig(args: string[]): AgentConfig {
  const config: AgentConfig = {
    serverUrl: DEFAULT_SERVER_URL,
    scanInterval: DEFAULT_INTERVAL,
    userId: userInfo().username + '@' + hostname(),
    providers: [...ALL_PROVIDERS],
    // Server auth key — env by default, overridable via --api-key.
    apiKey: process.env.ROOM_AGENT_API_KEY || '',
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    const next = args[i + 1]

    switch (arg) {
      case '--server':
      case '-s':
        if (next) { config.serverUrl = next; i++ }
        break
      case '--interval':
      case '-i':
        if (next) {
          const val = parseInt(next, 10)
          // Reject non-numeric/non-positive values (e.g. NaN from "abc", or 0):
          // an invalid interval would otherwise become NaN and make setInterval
          // fire with zero delay — a tight push loop. Keep the default + warn.
          if (Number.isFinite(val) && val > 0) {
            // Values under 1000 are treated as seconds, otherwise milliseconds
            config.scanInterval = val < 1000 ? val * 1000 : val
          } else {
            console.warn(`⚠ Ignoring invalid --interval "${next}"; keeping default ${config.scanInterval}ms`)
          }
          i++
        }
        break
      case '--user':
      case '-u':
        if (next) { config.userId = next; i++ }
        break
      case '--providers':
      case '-p':
        if (next) {
          // Validate against the known set instead of a blind cast: unknown
          // providers never match a scan result and would silently no-op,
          // which is hard to debug. Warn and drop them.
          const requested = next.split(',').map(p => p.trim()).filter(Boolean)
          const valid = requested.filter(p => KNOWN_PROVIDERS.has(p))
          const unknown = requested.filter(p => !KNOWN_PROVIDERS.has(p))
          if (unknown.length > 0) {
            console.warn(
              `⚠ Ignoring unknown provider(s): ${unknown.join(', ')} ` +
              `(known: ${[...KNOWN_PROVIDERS].join(', ')})`,
            )
          }
          if (valid.length > 0) config.providers = valid as Provider[]
          else console.warn(`⚠ No valid providers in --providers "${next}"; keeping default ${config.providers.join(', ')}`)
          i++
        }
        break
      case '--api-key':
      case '-k':
        if (next) { config.apiKey = next; i++ }
        break
      case '--help':
      case '-h':
        printHelp()
        process.exit(0)
    }
  }

  return config
}

function printHelp(): void {
  console.log(`
room-token-agent — Local CLI token scanner + pusher

Usage:
  room-token-agent [options]

Options:
  -s, --server <url>        Server URL (default: http://localhost:3210)
  -i, --interval <sec|ms>   Scan interval (default: 30s). Values < 1000 = seconds, >= 1000 = ms
  -u, --user <userId>       User ID (default: username@hostname)
  -p, --providers <list>    Comma-separated providers (default: claude,gemini,codex)
  -k, --api-key <key>       Server auth key (X-Agent-Key). Default: $ROOM_AGENT_API_KEY
  -h, --help                Show this help
  --once                    Run once and exit (no interval)

Examples:
  room-token-agent --server http://10.0.0.5:3210 --interval 60000
  room-token-agent --user alice --providers claude,gemini --once
`)
}
