import { IAICliAdapter } from '../interfaces/IAICliAdapter'
import { IStatusPatternProvider } from '../interfaces/IStatusPatternProvider'

/**
 * Global registry for AI CLI adapters
 *
 * Provides runtime registration and lookup of CLI adapters.
 * Implemented as a static singleton for easy global access,
 * matching the existing patterns in the codebase.
 *
 * @deprecated Use AdapterRegistry from @ist/adapters-core instead.
 * This registry is always empty at runtime — no adapters register into it.
 * The real adapters register into @ist/adapters-core's registry.
 * Kept for backward compatibility; will be removed in a future major version.
 *
 * @example
 * ```typescript
 * // Register adapters at application startup
 * import { AdapterRegistry } from '@ist/core'
 * import { ClaudeAdapter } from '@ist/adapter-claude'
 * import { CursorAdapter } from '@ist/adapter-cursor'
 *
 * AdapterRegistry.register(new ClaudeAdapter())
 * AdapterRegistry.register(new CursorAdapter())
 *
 * // Get adapter by type
 * const adapter = AdapterRegistry.get('claude')
 *
 * // Get default adapter
 * const defaultAdapter = AdapterRegistry.getDefault()
 *
 * // List all registered types
 * const types = AdapterRegistry.listTypes() // ['claude', 'cursor']
 * ```
 */
export class AdapterRegistry {
  private static adapters: Map<string, IAICliAdapter> = new Map()
  private static defaultType: string = 'claude'

  /**
   * Register an adapter
   * @param adapter - Adapter instance to register
   * @throws Error if adapter with same type is already registered
   */
  static register(adapter: IAICliAdapter): void {
    if (this.adapters.has(adapter.type)) {
      console.warn(`AdapterRegistry: Overwriting existing adapter '${adapter.type}'`)
    }
    this.adapters.set(adapter.type, adapter)
  }

  /**
   * Get adapter by type
   * @param type - CLI type identifier
   * @returns Adapter instance or undefined if not found
   */
  static get(type: string): IAICliAdapter | undefined {
    return this.adapters.get(type)
  }

  /**
   * Get adapter by type, throwing if not found
   * @param type - CLI type identifier
   * @returns Adapter instance
   * @throws Error if adapter not found
   */
  static getOrThrow(type: string): IAICliAdapter {
    const adapter = this.adapters.get(type)
    if (!adapter) {
      const available = this.listTypes().join(', ')
      throw new Error(
        `Adapter '${type}' not registered. Available: [${available}]`
      )
    }
    return adapter
  }

  /**
   * Get default adapter
   * @returns Default adapter instance
   * @throws Error if default adapter not registered
   */
  static getDefault(): IAICliAdapter {
    const adapter = this.adapters.get(this.defaultType)
    if (!adapter) {
      throw new Error(
        `Default adapter '${this.defaultType}' not registered. ` +
        `Call AdapterRegistry.register() first.`
      )
    }
    return adapter
  }

  /**
   * Set default adapter type
   * @param type - CLI type to set as default
   * @throws Error if adapter not registered
   */
  static setDefault(type: string): void {
    if (!this.adapters.has(type)) {
      throw new Error(`Cannot set default: Adapter '${type}' not registered`)
    }
    this.defaultType = type
  }

  /**
   * Get current default type
   */
  static getDefaultType(): string {
    return this.defaultType
  }

  /**
   * List all registered adapter types
   * @returns Array of registered type identifiers
   */
  static listTypes(): string[] {
    return Array.from(this.adapters.keys())
  }

  /**
   * Check if adapter exists
   * @param type - CLI type identifier
   */
  static has(type: string): boolean {
    return this.adapters.has(type)
  }

  /**
   * Unregister an adapter
   * @param type - CLI type identifier to remove
   * @returns true if adapter was removed, false if not found
   */
  static unregister(type: string): boolean {
    return this.adapters.delete(type)
  }

  /**
   * Clear all registered adapters
   * Useful for testing
   */
  static clear(): void {
    this.adapters.clear()
    this.defaultType = 'claude'
  }

  /**
   * Get all registered adapters
   * @returns Map of all registered adapters
   */
  static getAll(): Map<string, IAICliAdapter> {
    return new Map(this.adapters)
  }

  /**
   * Get all status pattern providers from registered adapters
   * Useful for StatusDetector to detect patterns from all CLIs
   * @returns Array of status pattern providers
   */
  static getAllPatternProviders(): IStatusPatternProvider[] {
    return Array.from(this.adapters.values()).map(
      adapter => adapter.getStatusPatternProvider()
    )
  }
}
