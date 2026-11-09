/**
 * Display module (cli-host · display).
 *
 * Narrow entry point for consumers that only render CLI identity (icon, colour,
 * label) — e.g. terminal-display, dashboard ui-core. Importable as
 * `@ist/cli-host-core/display`. Contains no launch helpers and no
 * detection/response knowledge.
 */
import { CliHostRegistry } from '../registry'
import type { DisplayConfig } from './types'

export type { DisplayConfig } from './types'

/**
 * Display config of a registered CLI host.
 * @throws Error (rich, diagnostics-embedded) if the type is not registered
 */
export function getDisplayConfig(type: string): DisplayConfig {
  return CliHostRegistry.getDisplayConfig(type)
}

/**
 * Display config of a registered CLI host, or undefined if not registered.
 */
export function tryGetDisplayConfig(type: string): DisplayConfig | undefined {
  return CliHostRegistry.tryGetDisplayConfig(type)
}
