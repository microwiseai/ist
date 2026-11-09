/**
 * LineDecoder hardening — a malformed line must not stall the stream.
 */
import { describe, it, expect } from 'vitest'
import { LineDecoder } from './protocol.js'

describe('LineDecoder — per-line resilience (MEDIUM fix)', () => {
  it('parses valid newline-delimited JSON', () => {
    const d = new LineDecoder<{ n: number }>()
    expect(d.push('{"n":1}\n{"n":2}\n')).toEqual([{ n: 1 }, { n: 2 }])
  })

  it('buffers a partial line across chunks', () => {
    const d = new LineDecoder<{ n: number }>()
    expect(d.push('{"n":')).toEqual([])
    expect(d.push('3}\n')).toEqual([{ n: 3 }])
  })

  it('skips a malformed line but STILL returns the valid messages after it (no hang)', () => {
    const errors: string[] = []
    const d = new LineDecoder<{ n: number }>((line) => errors.push(line))
    // Bad line in the MIDDLE — previously this threw and the caller discarded the whole chunk,
    // losing {"n":5} → the pending request for it never resolved (client hang).
    const out = d.push('{"n":4}\n{bad json]\n{"n":5}\n')
    expect(out).toEqual([{ n: 4 }, { n: 5 }])
    expect(errors).toEqual(['{bad json]'])
  })

  it('does not throw when onError is omitted', () => {
    const d = new LineDecoder<{ n: number }>()
    expect(() => d.push('nope\n{"n":6}\n')).not.toThrow()
    expect(d.push('{"n":7}\n')).toEqual([{ n: 7 }])
  })
})
