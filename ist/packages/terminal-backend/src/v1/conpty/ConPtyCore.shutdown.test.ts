/**
 * W-A A3 / D4 — ConPTY extension shutdownSupervisor({scope}) (fake transport / fake module, no daemon).
 * Pins: never auto-starts; 'all' needs daemon feature shutdown.scope (fail-closed, never sent to an
 * older router that would treat it as 'control'); the instance disconnects afterwards; killed names
 * are mapped to this namespace.
 */
import { describe, expect, it } from 'vitest'
import { fileURLToPath } from 'url'
import { ConPtyCore } from './ConPtyCore.js'
import { ALL_FEATURES, fakeWire, type FakeWire } from './fakeWire.testutil.js'
import { CapabilityUnsupportedError, InvalidOptionError } from '../errors.js'

const FAKE_MOD = fileURLToPath(new URL('./fakeSupervisorModule.testutil.ts', import.meta.url))
const reject = (p: Promise<unknown>) => p.then(() => undefined, (e) => e)

/** fakeWire + a router-style shutdown that records its argument. */
function withShutdown(w: FakeWire, reply: unknown): FakeWire {
  return Object.assign(w, {
    async shutdown(o?: unknown) {
      w.calls.push(['shutdown', o])
      return reply
    },
  })
}
const SCOPED = [...ALL_FEATURES, 'shutdown.scope']

describe('ConPtyCore.shutdownSupervisor (W-A A3)', () => {
  it("'all' sends scope, maps killed names to this namespace, and disconnects", async () => {
    const w1 = withShutdown(fakeWire({ protocol: 1, features: SCOPED }), { scope: 'all', killed: ['ist--a', 'ist--b', 'other--c'] })
    const w2 = fakeWire()
    const wires = [w1, w2]
    const b = new ConPtyCore({ transport: async () => wires.shift()! })
    await b.connect()
    expect(await b.shutdownSupervisor({ scope: 'all' })).toEqual({ scope: 'all', running: true, killed: ['a', 'b'], killedOther: 1 })
    expect(w1.calls.find(([op]) => op === 'shutdown')).toEqual(['shutdown', { scope: 'all' }])
    expect(w1.closed).toBe(true)
    expect(b.hello.protocol).toBe(0) // forgotten
    await b.hasSession('x') // next call connects again
    expect(w2.calls[0]).toEqual(['hello'])
  })

  it("'all' against a daemon without shutdown.scope → CapabilityUnsupported, nothing sent", async () => {
    const w = withShutdown(fakeWire(), { scope: 'control' })
    const b = new ConPtyCore({ transport: async () => w })
    const e = await reject(b.shutdownSupervisor({ scope: 'all' }))
    expect(e).toBeInstanceOf(CapabilityUnsupportedError)
    expect(String((e as Error).message)).toContain('shutdown.scope')
    expect(w.calls.some(([op]) => op === 'shutdown')).toBe(false)
  })

  it("'control' (default) works with an older router: plain shutdown, no scope field", async () => {
    const w = withShutdown(fakeWire(), undefined)
    const b = new ConPtyCore({ transport: async () => w })
    expect(await b.shutdownSupervisor()).toEqual({ scope: 'control', running: true })
    expect(w.calls.find(([op]) => op === 'shutdown')).toEqual(['shutdown', undefined])
    const w2 = withShutdown(fakeWire({ protocol: 1, features: SCOPED }), { scope: 'control' })
    expect(await new ConPtyCore({ transport: async () => w2 }).shutdownSupervisor({ scope: 'control' })).toEqual({ scope: 'control', running: true })
    expect(w2.calls.find(([op]) => op === 'shutdown')).toEqual(['shutdown', { scope: 'control' }])
  })

  it('no supervisor running → {running:false}, and none is started (even with autoStartDaemon)', async () => {
    // autoStartDaemon defaults to true. A spawn would be followed by a 10 s reachability wait.
    const b = new ConPtyCore({ supervisorModule: FAKE_MOD, pipePath: 'unreachable' })
    const t0 = Date.now()
    expect(await b.shutdownSupervisor({ scope: 'all' })).toEqual({ scope: 'all', running: false })
    expect(Date.now() - t0).toBeLessThan(2000)
  })

  it('rejects bad options, direct mode, and a wire without shutdown', async () => {
    const b = new ConPtyCore({ transport: async () => fakeWire() })
    expect(await reject(b.shutdownSupervisor({ scope: 'everything' as 'all' }))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(b.shutdownSupervisor({ force: true } as never))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(b.shutdownSupervisor())).toBeInstanceOf(CapabilityUnsupportedError) // fakeWire has no shutdown
    expect(await reject(new ConPtyCore({ mode: 'direct', supervisorModule: FAKE_MOD }).shutdownSupervisor())).toBeInstanceOf(CapabilityUnsupportedError)
  })
})
