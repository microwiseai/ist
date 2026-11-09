/**
 * Tests for display config
 */

import { describe, it, expect } from 'vitest'
import { getDisplayConfig, DEFAULT_CONFIG, getFallbackConfig } from '../config'
import { AdapterRegistry } from '@ist/adapters-core'

// Import adapters to register them for integration tests
import '@ist/adapters-claude'
import '@ist/adapters-cursor'
import '@ist/adapters-codex'
import '@ist/adapters-gemini'

describe('getDisplayConfig', () => {
  describe('known CLI types', () => {
    it('should return valid config for claude', () => {
      const config = getDisplayConfig('claude')

      expect(config).toBeDefined()
      expect(config.icon).toBeDefined()
      expect(typeof config.icon).toBe('string')
      expect(config.statusBarColor).toBeDefined()
      expect(config.statusBarLabel).toBeDefined()
    })

    it('should return valid config for cursor', () => {
      const config = getDisplayConfig('cursor')

      expect(config).toBeDefined()
      expect(config.icon).toBeDefined()
      expect(typeof config.icon).toBe('string')
      expect(config.statusBarColor).toBeDefined()
      expect(config.statusBarLabel).toBeDefined()
    })

    it('should return valid config for codex', () => {
      const config = getDisplayConfig('codex')

      expect(config).toBeDefined()
      expect(config.icon).toBeDefined()
      expect(typeof config.icon).toBe('string')
      expect(config.statusBarColor).toBeDefined()
      expect(config.statusBarLabel).toBeDefined()
    })

    it('should return valid config for gemini', () => {
      const config = getDisplayConfig('gemini')

      expect(config).toBeDefined()
      expect(config.icon).toBeDefined()
      expect(typeof config.icon).toBe('string')
      expect(config.statusBarColor).toBeDefined()
      expect(config.statusBarLabel).toBeDefined()
    })

    it('should return different configs for different CLI types', () => {
      const claude = getDisplayConfig('claude')
      const cursor = getDisplayConfig('cursor')

      // At least one property should differ
      const isDifferent =
        claude.icon !== cursor.icon ||
        claude.statusBarColor !== cursor.statusBarColor ||
        claude.statusBarLabel !== cursor.statusBarLabel

      expect(isDifferent).toBe(true)
    })
  })

  describe('unknown CLI types', () => {
    it('should return fallback config for unknown type', () => {
      const config = getDisplayConfig('unknown-cli-type')

      expect(config).toEqual(DEFAULT_CONFIG)
    })

    it('should return fallback config for empty string', () => {
      const config = getDisplayConfig('')

      expect(config).toEqual(DEFAULT_CONFIG)
    })

    it('should return config with default icon for unknown types', () => {
      const config = getDisplayConfig('nonexistent')

      expect(config.icon).toBe(DEFAULT_CONFIG.icon)
      expect(config.statusBarColor).toBe(DEFAULT_CONFIG.statusBarColor)
      expect(config.statusBarLabel).toBe(DEFAULT_CONFIG.statusBarLabel)
    })
  })
})

describe('getFallbackConfig', () => {
  it('should return DEFAULT_CONFIG', () => {
    const fallback = getFallbackConfig()

    expect(fallback).toEqual(DEFAULT_CONFIG)
  })

  it('should have required properties', () => {
    const fallback = getFallbackConfig()

    expect(fallback).toHaveProperty('icon')
    expect(fallback).toHaveProperty('statusBarColor')
    expect(fallback).toHaveProperty('statusBarLabel')
  })
})

describe('AdapterRegistry integration', () => {
  it('should have adapters registered', () => {
    // Adapters are auto-registered via imports in resolver.ts
    expect(AdapterRegistry.has('claude')).toBe(true)
    expect(AdapterRegistry.has('cursor')).toBe(true)
    expect(AdapterRegistry.has('codex')).toBe(true)
    expect(AdapterRegistry.has('gemini')).toBe(true)
  })

  it('should return false for unregistered adapters', () => {
    expect(AdapterRegistry.has('unknown')).toBe(false)
    expect(AdapterRegistry.has('')).toBe(false)
  })

  it('should list all registered types', () => {
    const types = AdapterRegistry.listTypes()

    expect(types).toContain('claude')
    expect(types).toContain('cursor')
    expect(types).toContain('codex')
    expect(types).toContain('gemini')
  })

  it('should get adapter and return valid display config', () => {
    const adapter = AdapterRegistry.get('claude')

    expect(adapter).toBeDefined()

    const config = adapter?.getDisplayConfig()
    expect(config).toBeDefined()
    expect(config?.icon).toBeDefined()
  })

  it('should return undefined for unknown adapter', () => {
    const adapter = AdapterRegistry.tryGet('unknown-adapter')

    expect(adapter).toBeUndefined()
  })
})
