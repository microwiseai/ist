/**
 * Tests for jsonl-parser
 */

import { describe, it, expect } from 'vitest'
import { parseJsonlLine } from './jsonl-parser.js'

describe('parseJsonlLine', () => {
  it('returns null for empty line', () => {
    expect(parseJsonlLine('')).toBeNull()
    expect(parseJsonlLine('   ')).toBeNull()
  })

  it('returns null for invalid JSON', () => {
    expect(parseJsonlLine('not json')).toBeNull()
    expect(parseJsonlLine('{invalid')).toBeNull()
  })

  it('returns null for non-assistant messages', () => {
    const userLine = JSON.stringify({
      type: 'user',
      message: { content: 'hello' }
    })
    expect(parseJsonlLine(userLine)).toBeNull()
  })

  it('returns null for assistant messages without usage', () => {
    const line = JSON.stringify({
      type: 'assistant',
      message: { content: 'hello' }
    })
    expect(parseJsonlLine(line)).toBeNull()
  })

  it('parses assistant message with usage', () => {
    const line = JSON.stringify({
      type: 'assistant',
      sessionId: 'test-session-123',
      timestamp: '2024-01-15T10:30:00Z',
      requestId: 'req-456',
      message: {
        model: 'claude-opus-4-5-20251101',
        usage: {
          input_tokens: 1000,
          output_tokens: 500,
          cache_creation_input_tokens: 200,
          cache_read_input_tokens: 5000,
        }
      }
    })

    const result = parseJsonlLine(line)
    expect(result).not.toBeNull()
    expect(result!.sessionId).toBe('test-session-123')
    expect(result!.model).toBe('claude-opus-4-5-20251101')
    expect(result!.requestId).toBe('req-456')
    expect(result!.usage.input_tokens).toBe(1000)
    expect(result!.usage.output_tokens).toBe(500)
    expect(result!.usage.cache_creation_input_tokens).toBe(200)
    expect(result!.usage.cache_read_input_tokens).toBe(5000)
  })

  it('handles missing optional fields', () => {
    const line = JSON.stringify({
      type: 'assistant',
      message: {
        usage: {
          input_tokens: 100,
          output_tokens: 50,
        }
      }
    })

    const result = parseJsonlLine(line)
    expect(result).not.toBeNull()
    expect(result!.sessionId).toBe('unknown')
    expect(result!.model).toBe('unknown')
    expect(result!.requestId).toBeUndefined()
  })
})
