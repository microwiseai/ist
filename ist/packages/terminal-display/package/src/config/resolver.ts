/**
 * Display Config Resolver
 *
 * Resolves display configuration from AdapterRegistry (SSOT)
 * with fallback to DEFAULT_DISPLAY_CONFIGS.
 */

import { DisplayConfig } from '../types'
import { DEFAULT_CONFIG, DEFAULT_DISPLAY_CONFIGS } from './defaults'

// Lazy-loaded AdapterRegistry from @ist/adapters-core (optional dependency)
let _AdapterRegistry: any = null
let _registryLoaded = false

function loadRegistry(): any {
  if (!_registryLoaded) {
    _registryLoaded = true
    try {
      _AdapterRegistry = require('@ist/adapters-core').AdapterRegistry
    } catch {
      // @ist/adapters-core not available - will use fallback configs
    }
  }
  return _AdapterRegistry
}

/**
 * Get display config for CLI type
 *
 * Resolution order:
 * 1. AdapterRegistry.tryGet(cliType).getDisplayConfig() (SSOT)
 * 2. DEFAULT_DISPLAY_CONFIGS[cliType] (safety net fallback)
 * 3. DEFAULT_CONFIG (generic fallback)
 *
 * @param cliType - CLI type (claude, cursor, codex, gemini, etc.)
 * @returns DisplayConfig for the CLI type
 *
 * @example
 * ```typescript
 * const config = getDisplayConfig('claude')
 * console.log(config.icon) // '✽'
 * ```
 */
export function getDisplayConfig(cliType: string): DisplayConfig {
  // Try AdapterRegistry first (SSOT)
  const registry = loadRegistry()
  if (registry) {
    try {
      const adapter = registry.tryGet(cliType)
      if (adapter) {
        const config = adapter.getDisplayConfig() as DisplayConfig & { tag?: string; titleIcon?: string }
        // Backward compatibility: fallback to tag or titleIcon if icon is undefined
        if (config.icon === undefined) {
          config.icon = config.tag ?? config.titleIcon ?? DEFAULT_CONFIG.icon
        }
        return config
      }
    } catch {
      // Registry lookup failed - fall through to defaults
    }
  }

  // Fallback to DEFAULT_DISPLAY_CONFIGS per cliType
  const fallback = DEFAULT_DISPLAY_CONFIGS[cliType]
  if (fallback) {
    return fallback
  }

  // Generic fallback
  return DEFAULT_CONFIG
}

// Backward compatibility exports (deprecated)
/**
 * @deprecated Use getDisplayConfig directly. AdapterRegistry is now read from @ist/adapters-core.
 */
export function setAdapterRegistry(_registry: unknown): void {
  // No-op for backward compatibility
}

/**
 * @deprecated Internal use only
 */
export function getAdapterRegistry(): unknown {
  return loadRegistry()
}
