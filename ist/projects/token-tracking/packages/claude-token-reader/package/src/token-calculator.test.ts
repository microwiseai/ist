/**
 * Tests for token-calculator
 */

import { describe, it, expect } from 'vitest'
import { calculateEntryCost, aggregateUsage, formatTokenCount, formatCost } from './token-calculator.js'
import type { ParsedUsageEntry } from './jsonl-parser.js'

describe('calculateEntryCost', () => {
  it('calculates cost for Opus model', () => {
    const usage = {
      input_tokens: 1000,
      output_tokens: 500,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    }
    const cost = calculateEntryCost(usage, 'claude-opus-4-5-20251101')
    // input: 1000 * 15 / 1M = 0.015
    // output: 500 * 75 / 1M = 0.0375
    expect(cost).toBeCloseTo(0.0525, 4)
  })

  it('calculates cost with cache tokens', () => {
    const usage = {
      input_tokens: 100,
      output_tokens: 100,
      cache_creation_input_tokens: 1000,
      cache_read_input_tokens: 10000,
    }
    const cost = calculateEntryCost(usage, 'claude-opus-4-5-20251101')
    // input: 100 * 15 / 1M = 0.0015
    // output: 100 * 75 / 1M = 0.0075
    // cache_creation: 1000 * 18.75 / 1M = 0.01875
    // cache_read: 10000 * 1.5 / 1M = 0.015
    expect(cost).toBeCloseTo(0.04275, 4)
  })

  it('uses default pricing for unknown model', () => {
    const usage = {
      input_tokens: 1000,
      output_tokens: 1000,
    }
    const cost = calculateEntryCost(usage, 'unknown-model')
    // default uses Sonnet pricing: input: 3, output: 15
    // input: 1000 * 3 / 1M = 0.003
    // output: 1000 * 15 / 1M = 0.015
    expect(cost).toBeCloseTo(0.018, 4)
  })
})

describe('aggregateUsage', () => {
  it('returns empty usage for empty array', () => {
    const result = aggregateUsage([])
    expect(result.totalTokens).toBe(0)
    expect(result.estimatedCostUSD).toBe(0)
    expect(result.messageCount).toBe(0)
  })

  it('aggregates multiple entries', () => {
    const entries: ParsedUsageEntry[] = [
      {
        sessionId: 'test-session',
        timestamp: new Date('2024-01-01'),
        model: 'claude-sonnet-4-20250514',
        usage: { input_tokens: 100, output_tokens: 50 },
        requestId: 'req1',
      },
      {
        sessionId: 'test-session',
        timestamp: new Date('2024-01-02'),
        model: 'claude-sonnet-4-20250514',
        usage: { input_tokens: 200, output_tokens: 100 },
        requestId: 'req2',
      },
    ]

    const result = aggregateUsage(entries)
    expect(result.sessionId).toBe('test-session')
    expect(result.inputTokens).toBe(300)
    expect(result.outputTokens).toBe(150)
    expect(result.totalTokens).toBe(450)
    expect(result.messageCount).toBe(2)
  })

  it('deduplicates by requestId', () => {
    const entries: ParsedUsageEntry[] = [
      {
        sessionId: 'test',
        timestamp: new Date(),
        model: 'claude-sonnet-4-20250514',
        usage: { input_tokens: 100, output_tokens: 50 },
        requestId: 'same-req',
      },
      {
        sessionId: 'test',
        timestamp: new Date(),
        model: 'claude-sonnet-4-20250514',
        usage: { input_tokens: 100, output_tokens: 50 },
        requestId: 'same-req', // duplicate
      },
    ]

    const result = aggregateUsage(entries)
    expect(result.inputTokens).toBe(100) // not 200
    expect(result.messageCount).toBe(1) // not 2
  })
})

describe('formatTokenCount', () => {
  it('formats small numbers as-is', () => {
    expect(formatTokenCount(500)).toBe('500')
    expect(formatTokenCount(999)).toBe('999')
  })

  it('formats thousands with K', () => {
    expect(formatTokenCount(1000)).toBe('1.0K')
    expect(formatTokenCount(1500)).toBe('1.5K')
    expect(formatTokenCount(999999)).toBe('1000.0K')
  })

  it('formats millions with M', () => {
    expect(formatTokenCount(1000000)).toBe('1.0M')
    expect(formatTokenCount(2500000)).toBe('2.5M')
  })
})

describe('formatCost', () => {
  it('formats tiny costs with 4 decimals', () => {
    expect(formatCost(0.001)).toBe('$0.0010')
    expect(formatCost(0.0099)).toBe('$0.0099')
  })

  it('formats small costs with 3 decimals', () => {
    expect(formatCost(0.01)).toBe('$0.010')
    expect(formatCost(0.999)).toBe('$0.999')
  })

  it('formats larger costs with 2 decimals', () => {
    expect(formatCost(1.00)).toBe('$1.00')
    expect(formatCost(99.99)).toBe('$99.99')
  })
})
