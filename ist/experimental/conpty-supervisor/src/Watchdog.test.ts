/**
 * Watchdog unit tests (R4 keepalive/auto-restart) — DI'd spawn + liveness, driven via checkOnce().
 */
import { describe, it, expect } from 'vitest'
import { Watchdog, defaultIsAlive } from './Watchdog.js'

describe('Watchdog', () => {
  it('checkOnce is a no-op while the target is alive', () => {
    let pid = 100
    const alive = new Set([100])
    const wd = new Watchdog({ spawn: () => ++pid, isAlive: (p) => alive.has(p) })
    wd.currentPid = 100
    expect(wd.checkOnce()).toBeNull()
    expect(wd.currentPid).toBe(100)
    expect(wd.restarts).toEqual([])
  })

  it('respawns the target when it dies, recording the restart', () => {
    const alive = new Set<number>()
    let next = 201 // next respawn returns 202 (distinct from the boot pid 201)
    const wd = new Watchdog({ spawn: () => ++next, isAlive: (p) => alive.has(p) })
    // boot
    alive.add(201)
    wd.currentPid = 201
    expect(wd.checkOnce()).toBeNull()
    // target dies
    alive.delete(201)
    const rec = wd.checkOnce()
    expect(rec).toEqual({ oldPid: 201, newPid: 202 })
    expect(wd.currentPid).toBe(202)
    expect(wd.restarts).toEqual([{ oldPid: 201, newPid: 202 }])
  })

  it('start() spawns the first target', () => {
    let pid = 0
    const wd = new Watchdog({ spawn: () => ++pid, isAlive: () => true, intervalMs: 999999 })
    wd.start()
    expect(wd.currentPid).toBe(1)
    wd.stop()
  })

  it('defaultIsAlive reports true for the current process, false for a bogus pid', () => {
    expect(defaultIsAlive(process.pid)).toBe(true)
    expect(defaultIsAlive(2147483000)).toBe(false)
  })
})

describe('Watchdog exit-code policy (W-A A3)', () => {
  /** Spawner whose targets report exit codes; `die(code)` ends the current one. */
  function harness() {
    let pid = 1000
    const exits = new Map<number, (c: number | null) => void>()
    const alive = new Set<number>()
    let t = 0
    const done: number[] = []
    const wd = new Watchdog({
      spawn: () => {
        const p = ++pid
        alive.add(p)
        return { pid: p, onExit: (cb) => exits.set(p, cb) }
      },
      isAlive: (p) => alive.has(p),
      intervalMs: 999999,
      now: () => t,
      onDone: (c) => done.push(c),
    })
    const die = (code: number | null) => {
      const p = wd.currentPid!
      alive.delete(p)
      exits.get(p)!(code)
    }
    return { wd, die, done, advance: (ms: number) => (t += ms) }
  }

  it.each([[0], [75]])('exit %i → no respawn, watchdog stops and reports done', (code) => {
    const h = harness()
    h.wd.start()
    h.die(code)
    expect(h.wd.restarts).toEqual([])
    expect(h.wd.doneCode).toBe(code)
    expect(h.done).toEqual([code])
    expect(h.wd.checkOnce()).toBeNull()
  })

  it.each([[76], [1], [null]])('exit %s → respawned immediately (on the exit event)', (code) => {
    const h = harness()
    h.wd.start()
    h.die(code)
    expect(h.wd.restarts).toEqual([{ oldPid: 1001, newPid: 1002 }])
    expect(h.done).toEqual([])
  })

  it('crash loop: the 6th respawn within 10 s backs off 2 s, then 4 s; stable 10 s resets', () => {
    const h = harness()
    h.wd.start()
    for (let i = 0; i < 5; i++) {
      h.advance(100)
      h.die(1)
    }
    expect(h.wd.restarts).toHaveLength(5)
    h.advance(100)
    h.die(1) // 6th
    expect(h.wd.restarts).toHaveLength(5)
    expect(h.wd.backoffMs).toBe(2000)
    h.advance(1999)
    expect(h.wd.checkOnce()).toBeNull()
    h.advance(1)
    expect(h.wd.checkOnce()).not.toBeNull()
    expect(h.wd.restarts).toHaveLength(6)
    h.advance(100)
    h.die(1)
    expect(h.wd.backoffMs).toBe(4000)
    h.advance(4000)
    expect(h.wd.checkOnce()).not.toBeNull()
    h.advance(10_000)
    expect(h.wd.checkOnce()).toBeNull() // alive and stable
    expect(h.wd.backoffMs).toBe(0)
  })

  it('an exit of a superseded target is ignored', () => {
    const h = harness()
    h.wd.start()
    h.die(1)
    expect(h.wd.currentPid).toBe(1002)
    expect(h.wd.checkOnce()).toBeNull()
    expect(h.wd.restarts).toHaveLength(1)
  })
})
