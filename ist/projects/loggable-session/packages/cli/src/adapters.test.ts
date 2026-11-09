/**
 * Adapter Registration Tests
 *
 * Tests that all CLI adapters are properly registered when importing the CLI.
 * Adapters register with @ist/adapters-core's AdapterRegistry.
 */

import { describe, it, expect, beforeAll } from 'vitest'

// Use adapters-core registry where adapters actually register themselves
import { AdapterRegistry } from '@ist/adapters-core'

// Import adapters to trigger registration (same as cli.ts does)
import '@ist/adapters-claude'
import '@ist/adapters-cursor'
import '@ist/adapters-codex'
import '@ist/adapters-gemini'

describe('Adapter Registration', () => {
  beforeAll(() => {
    // Adapters auto-register on import, so by now they should be registered
  })

  it('should register all CLI types', () => {
    const types = AdapterRegistry.listTypes()
    expect(types).toContain('claude')
    expect(types).toContain('cursor')
    expect(types).toContain('codex')
    expect(types).toContain('gemini')
  })

  it('should have at least 4 registered adapters', () => {
    const types = AdapterRegistry.listTypes()
    expect(types.length).toBeGreaterThanOrEqual(4)
  })

  describe('Claude Adapter', () => {
    it('should retrieve claude adapter', () => {
      const adapter = AdapterRegistry.get('claude')
      expect(adapter).toBeDefined()
      expect(adapter?.type).toBe('claude')
    })

    it('should have correct command', () => {
      const adapter = AdapterRegistry.get('claude')
      expect(adapter?.command).toBe('claude')
    })
  })

  describe('Cursor Adapter', () => {
    it('should retrieve cursor adapter', () => {
      const adapter = AdapterRegistry.get('cursor')
      expect(adapter).toBeDefined()
      expect(adapter?.type).toBe('cursor')
    })

    it('should have correct command', () => {
      const adapter = AdapterRegistry.get('cursor')
      expect(adapter?.command).toBe('cursor-agent')
    })
  })

  describe('Codex Adapter', () => {
    it('should retrieve codex adapter', () => {
      const adapter = AdapterRegistry.get('codex')
      expect(adapter).toBeDefined()
      expect(adapter?.type).toBe('codex')
    })

    it('should have correct command', () => {
      const adapter = AdapterRegistry.get('codex')
      expect(adapter?.command).toBe('codex')
    })
  })

  describe('Gemini Adapter', () => {
    it('should retrieve gemini adapter', () => {
      const adapter = AdapterRegistry.get('gemini')
      expect(adapter).toBeDefined()
      expect(adapter?.type).toBe('gemini')
    })

    it('should have correct command', () => {
      const adapter = AdapterRegistry.get('gemini')
      expect(adapter?.command).toBe('gemini')
    })
  })
})
