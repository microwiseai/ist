import { describe, it, expect } from 'vitest'
import { normalizeSessionName } from '../sessionName.js'

describe('normalizeSessionName (QA HIGH-1/MED-2)', () => {
  it('maps every alias of one pane to the canonical name', () => {
    for (const alias of ['worker', 'ist--worker', 'logsession-worker', '=ist--worker:', '=ist--worker:0.1', '=worker:', '  ist--worker  ']) {
      expect(normalizeSessionName(alias)).toBe('worker')
    }
  })
  it('strips ONE prefix only (ist--ist--x is the pane of session "ist--x")', () => {
    expect(normalizeSessionName('ist--ist--x')).toBe('ist--x')
  })
  it('keeps a bare prefix-looking name and names containing the prefix mid-string', () => {
    expect(normalizeSessionName('ist--')).toBe('ist--')
    expect(normalizeSessionName('my-ist--x')).toBe('my-ist--x')
  })
})
