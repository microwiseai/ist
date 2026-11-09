/**
 * Tests for TokenProducerSupervisor (§3.5 option A): spawn / respawn / kill
 * lifecycle with a mock spawn — no real processes, no token/data logic involved.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { TokenProducerSupervisor, type SupervisedChild, type SpawnFn } from './token-producer-supervisor.js'

/** A controllable fake child: flip `dead` to simulate the process exiting. */
function makeFakeChild(pid: number) {
  const child = {
    pid,
    dead: false,
    killed: false,
    alive() { return !this.dead },
    kill() { this.killed = true; this.dead = true },
  }
  return child as SupervisedChild & { dead: boolean; killed: boolean }
}

describe('TokenProducerSupervisor', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  function harness() {
    const spawned: Array<ReturnType<typeof makeFakeChild>> = []
    const spawnFn: SpawnFn = vi.fn((_cmd: string, _args: string[]) => {
      const c = makeFakeChild(1000 + spawned.length)
      spawned.push(c)
      return c
    })
    const sup = new TokenProducerSupervisor({ command: 'room-token-agent', args: ['--once=false'], checkIntervalMs: 30_000, spawnFn, log: () => {} })
    return { sup, spawned, spawnFn }
  }

  it('spawns the producer once on start', () => {
    const { sup, spawned, spawnFn } = harness()
    sup.start()
    expect(spawnFn).toHaveBeenCalledTimes(1)
    expect(spawnFn).toHaveBeenCalledWith('room-token-agent', ['--once=false'])
    expect(spawned).toHaveLength(1)
    expect(sup.pid).toBe(1000)
    sup.stop()
  })

  it('does NOT respawn while the child is alive', () => {
    const { sup, spawnFn } = harness()
    sup.start()
    vi.advanceTimersByTime(30_000 * 3) // three ensure-running ticks
    expect(spawnFn).toHaveBeenCalledTimes(1) // still the original
    sup.stop()
  })

  it('respawns when the child dies (self-healing)', () => {
    const { sup, spawned, spawnFn } = harness()
    sup.start()
    expect(spawnFn).toHaveBeenCalledTimes(1)
    spawned[0].dead = true            // simulate the producer crashing
    vi.advanceTimersByTime(30_000)    // next ensure-running tick
    expect(spawnFn).toHaveBeenCalledTimes(2)
    expect(sup.pid).toBe(1001)        // new child
    sup.stop()
  })

  it('kills the child on stop and stops watching (no respawn after stop)', () => {
    const { sup, spawned, spawnFn } = harness()
    sup.start()
    const first = spawned[0]
    sup.stop()
    expect(first.killed).toBe(true)
    // even after the child is dead, no further spawns happen post-stop
    vi.advanceTimersByTime(30_000 * 5)
    expect(spawnFn).toHaveBeenCalledTimes(1)
  })

  it('start() is idempotent (no duplicate watchers/children)', () => {
    const { sup, spawnFn } = harness()
    sup.start()
    sup.start() // second call should be a no-op
    expect(spawnFn).toHaveBeenCalledTimes(1)
    sup.stop()
  })

  it('ensureRunning can be invoked directly and respawns a dead child', () => {
    const { sup, spawned, spawnFn } = harness()
    sup.start()
    spawned[0].dead = true
    sup.ensureRunning()
    expect(spawnFn).toHaveBeenCalledTimes(2)
    sup.stop()
  })
})
