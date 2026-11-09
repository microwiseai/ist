/**
 * Default Display Configuration
 *
 * Safety net fallback configs when @ist/adapters-core is not available
 * or an adapter is not registered.
 */

import { DisplayConfig } from '../types'

/**
 * Default fallback display config (generic/unknown CLI)
 */
export const DEFAULT_CONFIG: DisplayConfig = {
  icon: '◆',
  statusBarColor: 'gray',
  statusBarLabel: 'CLI',
}

/**
 * Per-CLI-type fallback display configs
 * Safety net when AdapterRegistry is unavailable
 */
export const DEFAULT_DISPLAY_CONFIGS: Record<string, DisplayConfig> = {
  claude: {
    icon: '✽',
    statusBarColor: 'magenta',
    statusBarLabel: 'Claude Code',
  },
  cursor: {
    icon: '⬢',
    statusBarColor: 'blue',
    statusBarLabel: 'Cursor Agent',
  },
  codex: {
    icon: '◇',
    statusBarColor: 'cyan',
    statusBarLabel: 'Codex',
  },
  gemini: {
    icon: '✦',
    statusBarColor: 'yellow',
    statusBarLabel: 'Gemini',
  },
}

/**
 * Get fallback config when no adapter is registered
 */
export function getFallbackConfig(): DisplayConfig {
  return DEFAULT_CONFIG
}
