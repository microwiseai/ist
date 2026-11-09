import { describe, it, expect } from 'vitest'
import { evaluateIdleSettle, type IdleSettleState } from '../noise.js'

/**
 * Idle-settle debounce (D) — unit tests.
 *
 * Verifies the "one 'Ready for input' per task completion" contract:
 *  - flapping (active/idle every poll) is suppressed until idle truly settles,
 *  - a settled idle fires exactly once,
 *  - it re-arms only after sustained working (real next task), not after
 *    flap-length active flickers,
 *  - feature-off and startup-idle produce no notifications.
 */

const IDLE_SETTLE_MS = 4000
const WORKING_REARM_MS = 3000

interface Store {
  idleSince: number | null
  workSince: number | null
  idleArmed: boolean
}

function fresh(): Store {
  return { idleSince: null, workSince: null, idleArmed: false }
}

/** Feed one poll into the state machine; mutate store; return whether it fired. */
function poll(
  store: Store,
  now: number,
  state: IdleSettleState,
  idleSettleMs = IDLE_SETTLE_MS,
  workingRearmMs = WORKING_REARM_MS
): boolean {
  const r = evaluateIdleSettle({
    now,
    state,
    idleSince: store.idleSince,
    workSince: store.workSince,
    idleArmed: store.idleArmed,
    idleSettleMs,
    workingRearmMs,
  })
  store.idleSince = r.idleSince
  store.workSince = r.workSince
  store.idleArmed = r.idleArmed
  return r.notify
}

/** Run a sequence of {t, state} polls; return the times at which it fired. */
function run(store: Store, seq: Array<{ t: number; s: IdleSettleState }>): number[] {
  const fired: number[] = []
  for (const { t, s } of seq) if (poll(store, t, s)) fired.push(t)
  return fired
}

describe('evaluateIdleSettle (idle-settle debounce)', () => {
  it('does NOT notify for startup idle with no prior work (armed=false)', () => {
    const s = fresh()
    // Idle for a long time, but no work was ever observed → never fires.
    const fired = run(s, [
      { t: 0, s: 'idle' },
      { t: 2000, s: 'idle' },
      { t: 5000, s: 'idle' },
      { t: 20000, s: 'idle' },
    ])
    expect(fired).toEqual([])
    expect(s.idleArmed).toBe(false)
  })

  it('arms after sustained working, then fires ONCE on settled idle', () => {
    const s = fresh()
    // Work continuously for >= WORKING_REARM_MS → arm.
    poll(s, 0, 'working')
    poll(s, 3000, 'working') // 3s continuous → armed
    expect(s.idleArmed).toBe(true)
    // Now go idle; must persist IDLE_SETTLE_MS before firing.
    expect(poll(s, 3500, 'idle')).toBe(false) // idle 0ms
    expect(poll(s, 6000, 'idle')).toBe(false) // idle 2.5s < 4s
    expect(poll(s, 7500, 'idle')).toBe(true) // idle 4s → FIRE
    // Disarmed: stays idle → never fires again this episode.
    expect(poll(s, 9000, 'idle')).toBe(false)
    expect(poll(s, 30000, 'idle')).toBe(false)
    expect(s.idleArmed).toBe(false)
  })

  it('suppresses flapping (active/idle every second) — no notification', () => {
    const s = fresh()
    // First arm with real work.
    poll(s, 0, 'working')
    poll(s, 3000, 'working') // armed
    // Now the thinking spinner flaps: idle 1s, working 1s, idle 1s ...
    // Each idle burst is < IDLE_SETTLE_MS and each working burst < WORKING_REARM_MS.
    const seq: Array<{ t: number; s: IdleSettleState }> = []
    let t = 4000
    for (let i = 0; i < 20; i++) {
      seq.push({ t, s: i % 2 === 0 ? 'idle' : 'working' })
      t += 1000
    }
    const fired = run(s, seq)
    expect(fired).toEqual([]) // flap never settles → never fires
  })

  it('fires once, then re-arms only after a NEW sustained work run', () => {
    const s = fresh()
    // Task 1: work → settle → fire.
    poll(s, 0, 'working')
    poll(s, 3000, 'working')
    poll(s, 3000, 'idle')
    expect(poll(s, 7000, 'idle')).toBe(true) // task-1 completion
    expect(s.idleArmed).toBe(false)

    // A flap-length active flicker (< WORKING_REARM_MS) must NOT re-arm.
    poll(s, 8000, 'working') // 0ms
    poll(s, 8500, 'idle') // only 0.5s of work → not armed
    expect(s.idleArmed).toBe(false)
    expect(poll(s, 13000, 'idle')).toBe(false) // settled but disarmed → silent

    // Task 2: genuine sustained work re-arms, next settle fires again.
    poll(s, 14000, 'working')
    poll(s, 17500, 'working') // 3.5s continuous → re-armed
    expect(s.idleArmed).toBe(true)
    poll(s, 17500, 'idle')
    expect(poll(s, 22000, 'idle')).toBe(true) // task-2 completion
  })

  it('resets the working streak if working is interrupted before re-arm', () => {
    const s = fresh()
    poll(s, 0, 'working') // work starts
    poll(s, 2000, 'working') // 2s < 3s, not armed
    poll(s, 2500, 'idle') // interrupts → workSince cleared
    expect(s.idleArmed).toBe(false)
    poll(s, 3000, 'working') // work restarts from 0
    poll(s, 5000, 'working') // 2s again < 3s → still not armed
    expect(s.idleArmed).toBe(false)
    poll(s, 6100, 'working') // now 3.1s continuous → armed
    expect(s.idleArmed).toBe(true)
  })

  it('waiting breaks the idle streak but preserves arming/work', () => {
    const s = fresh()
    poll(s, 0, 'working')
    poll(s, 3000, 'working') // armed
    poll(s, 3200, 'idle') // idle starts at 3200
    poll(s, 4000, 'waiting') // prompt appears → idleSince cleared, still armed
    expect(s.idleArmed).toBe(true)
    expect(s.idleSince).toBeNull()
    // Prompt resolved → idle re-debounces from scratch, then fires.
    poll(s, 5000, 'idle') // idle restarts at 5000
    expect(poll(s, 8000, 'idle')).toBe(false) // 3s < 4s
    expect(poll(s, 9000, 'idle')).toBe(true) // 4s → FIRE
  })

  it('stopped clears both idle and work streaks', () => {
    const s = fresh()
    poll(s, 0, 'working')
    poll(s, 3000, 'working') // armed
    poll(s, 3500, 'stopped')
    expect(s.workSince).toBeNull()
    expect(s.idleSince).toBeNull()
    // idleArmed is preserved by design (a re-attach can still fire after work),
    // but there is no accumulated idle/work, so nothing fires immediately.
    expect(poll(s, 3600, 'idle')).toBe(false)
  })

  it('is disabled when idleSettleMs <= 0 (never notifies, state inert)', () => {
    const s = fresh()
    const fired: number[] = []
    for (let t = 0; t <= 60000; t += 1000) {
      const st: IdleSettleState = t < 10000 ? 'working' : 'idle'
      if (poll(s, t, st, 0, WORKING_REARM_MS)) fired.push(t)
    }
    expect(fired).toEqual([])
    expect(s.idleArmed).toBe(false)
    expect(s.idleSince).toBeNull()
  })
})
