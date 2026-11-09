/**
 * Tests for episodeHook: the PromptCapturer subclass SessionMonitor uses as its
 * "waiting episode ended" hook (audit dedupe reset).
 */
import { describe, it, expect, vi } from 'vitest'
import { buildEpisodeCapturer } from '../cli/episodeHook.js'

/** Hooked capturer (asserts the hook is present). */
function cap(...args: Parameters<typeof buildEpisodeCapturer>): any {
  const r = buildEpisodeCapturer(...args)
  expect(r.hooked).toBe(true)
  return r.capture
}

class FakeCapturer {
  calls: string[] = []
  constructor(public opts: any) {}
  onWaiting(s: string) { this.calls.push(`wait:${s}`); return 'cap-1' }
  onDecision(s: string) { this.calls.push(`dec:${s}`) }
  resetEpisode(s: string) { this.calls.push(`reset:${s}`) }
}

describe('buildEpisodeCapturer', () => {
  it('capture on: delegates to PromptCapturer and fires onEpisodeEnd on resetEpisode', () => {
    const ended: string[] = []
    const opts = { manager: 'mgr', source: 'watch' }
    const pc: any = cap({ PromptCapturer: FakeCapturer as any }, opts, (s) => ended.push(s))
    expect(pc).toBeInstanceOf(FakeCapturer) // SessionMonitor matches by instanceof
    expect(pc.captureOptions).toBe(opts)
    expect(pc.opts).toMatchObject(opts)
    expect(pc.onWaiting('w', 'scr', 'prompt')).toBe('cap-1')
    pc.onDecision('w', 'cap-1', {})
    pc.resetEpisode('w')
    expect(pc.calls).toEqual(['wait:w', 'dec:w', 'reset:w'])
    expect(ended).toEqual(['w'])
  })

  it('capture off: inert (stores nothing) but still reports episode ends', () => {
    const ended: string[] = []
    const pc: any = cap({ PromptCapturer: FakeCapturer as any }, false, (s) => ended.push(s))
    expect(pc.captureOptions).toBe(false)
    expect(pc.onWaiting('w', 'scr', 'prompt')).toBeNull()
    pc.onDecision('w', null, {})
    pc.resetEpisode('w')
    expect(pc.calls).toEqual(['reset:w'])
    expect(ended).toEqual(['w'])
    // capture off → a no-op store is injected (no PromptCaptureStore / prune of ~/.ist/smon/prompts)
    expect(pc.opts.store.dir).toBe('(prompt capture off)')
    expect(pc.opts.dir).toBeUndefined()
  })

  it('a throwing onEpisodeEnd never escapes into the monitor', () => {
    const pc: any = cap({ PromptCapturer: FakeCapturer as any }, false, () => { throw new Error('x') })
    expect(() => pc.resetEpisode('w')).not.toThrow()
  })

  it('no PromptCapturer (old smon-core) or construction failure → plain options (capture unchanged, no hook)', () => {
    const opts = { manager: 'm' }
    expect(buildEpisodeCapturer(null, opts, vi.fn())).toEqual({ capture: opts, hooked: false })
    expect(buildEpisodeCapturer(null, false, vi.fn())).toEqual({ capture: false, hooked: false })
    class Boom { constructor() { throw new Error('boom') } }
    expect(buildEpisodeCapturer({ PromptCapturer: Boom as any }, opts, vi.fn())).toEqual({ capture: opts, hooked: false })
  })

  it('works with the real smon-core PromptCapturer (capture off → no store writes)', async () => {
    const { PromptCapturer } = await import('@ist/smon-core')
    const ended: string[] = []
    const pc: any = cap({ PromptCapturer }, false, (s) => ended.push(s))
    expect(pc).toBeInstanceOf(PromptCapturer)
    expect(pc.store.dir).toBe('(prompt capture off)') // never the default ~/.ist/smon/prompts store
    expect(pc.onWaiting('w', 'Do you want to proceed?\n❯ 1. Yes', 'prompt')).toBeNull()
    pc.resetEpisode('w')
    expect(ended).toEqual(['w'])
  })
})
