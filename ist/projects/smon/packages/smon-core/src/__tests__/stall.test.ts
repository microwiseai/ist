import { describe, it, expect } from 'vitest'
import { evaluateStall, hashScreen, StallSignals, StallEvaluation } from '../stall.js'

const KNOWN: StallEvaluation = { active: false, promptLike: false, cleanIdle: false }

function sig(over: Partial<StallSignals> = {}): StallSignals {
  return {
    now: 200_000,
    screenHash: 'h1',
    prevHash: 'h1',
    screenChangeAt: 0, // static since t=0 → 200s static
    lastAlert: null,
    stallThreshold: 180_000, // 180s
    alive: true,
    serverPrimary: 'idle',
    evaluation: KNOWN, // adapter recognizes nothing → candidate
    ...over,
  }
}

describe('evaluateStall', () => {
  it('disabled when threshold <= 0 (opt-in off)', () => {
    expect(evaluateStall(sig({ stallThreshold: 0 })).kind).toBe('disabled')
  })

  it('resets (re-arms) on first sight and on screen change', () => {
    expect(evaluateStall(sig({ prevHash: null })).kind).toBe('reset')
    const r = evaluateStall(sig({ prevHash: 'old', screenHash: 'new' }))
    expect(r.kind).toBe('reset')
    if (r.kind === 'reset') expect(r.changeAt).toBe(200_000)
  })

  it('holds while static but below threshold', () => {
    const r = evaluateStall(sig({ screenChangeAt: 100_000 })) // 100s < 180s
    expect(r).toEqual({ kind: 'hold', reason: 'below-threshold' })
  })

  it('ALERTS when static past threshold + alive + not-waiting + adapter recognizes nothing', () => {
    const r = evaluateStall(sig())
    expect(r.kind).toBe('alert')
    if (r.kind === 'alert') expect(r.staticForMs).toBe(200_000)
  })

  it('throttles to one alert per episode (lastAlert set → hold)', () => {
    expect(evaluateStall(sig({ lastAlert: 199_000 }))).toEqual({
      kind: 'hold',
      reason: 'already-alerted',
    })
  })

  it('does not alert when agent is not alive', () => {
    expect(evaluateStall(sig({ alive: false })).kind).toBe('hold')
  })

  it('does not alert when server already handles it as waiting', () => {
    expect(evaluateStall(sig({ serverPrimary: 'waiting' }))).toEqual({
      kind: 'hold',
      reason: 'server-waiting',
    })
  })

  it('stays off when no evaluator is injected (safe default)', () => {
    expect(evaluateStall(sig({ evaluation: null }))).toEqual({
      kind: 'hold',
      reason: 'no-evaluator',
    })
  })

  it('defers when the adapter recognizes the state (active / prompt / clean-idle)', () => {
    expect(evaluateStall(sig({ evaluation: { active: true, promptLike: false, cleanIdle: false } })).kind).toBe('hold')
    expect(evaluateStall(sig({ evaluation: { active: false, promptLike: true, cleanIdle: false } })).kind).toBe('hold')
    expect(evaluateStall(sig({ evaluation: { active: false, promptLike: false, cleanIdle: true } })).kind).toBe('hold')
  })
})

describe('hashScreen', () => {
  it('is stable and distinguishes different content', () => {
    expect(hashScreen('abc')).toBe(hashScreen('abc'))
    expect(hashScreen('abc')).not.toBe(hashScreen('abd'))
    expect(hashScreen('')).toBe(hashScreen(''))
  })
})
