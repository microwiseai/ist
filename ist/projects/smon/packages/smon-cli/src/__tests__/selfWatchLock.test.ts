import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, utimesSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createSelfWatchLock, selfWatchDir } from '../cli/selfWatchLock.js'
import { createSelfWatchController } from '../cli/selfWatchController.js'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'smon-selfwatch-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const alive = (set: number[]) => (pid: number) => set.includes(pid)

describe('selfWatchLock', () => {
  it('default dir is ~/.ist/smon/self-watch', () => {
    expect(selfWatchDir('/h')).toBe(join('/h', '.ist', 'smon', 'self-watch'))
  })

  it('rejects unsafe session names', () => {
    expect(() => createSelfWatchLock('../x', { dir })).toThrow(/invalid session name/)
    expect(() => createSelfWatchLock('a/b', { dir })).toThrow(/invalid session name/)
  })

  it('only one of two daemons acquires; the file records the owner pid', () => {
    const a = createSelfWatchLock('mgr', { dir, pid: 100, isAlive: alive([100, 200]) })
    const b = createSelfWatchLock('mgr', { dir, pid: 200, isAlive: alive([100, 200]) })
    expect(a.tryAcquire()).toBe(true)
    expect(b.tryAcquire()).toBe(false)
    expect(a.held()).toBe(true)
    expect(b.held()).toBe(false)
    expect(JSON.parse(readFileSync(a.path, 'utf8')).pid).toBe(100)
  })

  it('re-acquire by the holder is idempotent', () => {
    const a = createSelfWatchLock('mgr', { dir, pid: 100, isAlive: alive([100]) })
    expect(a.tryAcquire()).toBe(true)
    expect(a.tryAcquire()).toBe(true)
  })

  it('release removes the file; the other daemon then takes over', () => {
    const a = createSelfWatchLock('mgr', { dir, pid: 100, isAlive: alive([100, 200]) })
    const b = createSelfWatchLock('mgr', { dir, pid: 200, isAlive: alive([100, 200]) })
    a.tryAcquire()
    a.release()
    expect(existsSync(a.path)).toBe(false)
    expect(b.tryAcquire()).toBe(true)
  })

  it('a stale lock (dead owner) is replaced', () => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'mgr.lock'), JSON.stringify({ pid: 999, at: 'x' }))
    const b = createSelfWatchLock('mgr', { dir, pid: 200, isAlive: alive([200]) })
    expect(b.tryAcquire()).toBe(true)
    expect(JSON.parse(readFileSync(b.path, 'utf8')).pid).toBe(200)
  })

  it('QA MED-6: a fresh unreadable/EMPTY lock is treated as a live owner (it may be mid-write)', () => {
    for (const body of ['', '{ corrupt']) {
      writeFileSync(join(dir, 'mgr.lock'), body)
      const b = createSelfWatchLock('mgr', { dir, pid: 200, isAlive: alive([200]) })
      expect(b.tryAcquire(), JSON.stringify(body)).toBe(false)
      expect(readFileSync(join(dir, 'mgr.lock'), 'utf8')).toBe(body)
    }
  })

  it('an unreadable lock older than unreadableStaleMs is stale and replaced', () => {
    writeFileSync(join(dir, 'mgr.lock'), '')
    const old = new Date(Date.now() - 60_000)
    utimesSync(join(dir, 'mgr.lock'), old, old)
    const b = createSelfWatchLock('mgr', { dir, pid: 200, isAlive: alive([200]) })
    expect(b.tryAcquire()).toBe(true)
    expect(JSON.parse(readFileSync(b.path, 'utf8')).pid).toBe(200)
  })

  it('create is write-temp-then-link: complete content, no temp leftovers', () => {
    const a = createSelfWatchLock('mgr', { dir, pid: 100, isAlive: alive([100]) })
    expect(a.tryAcquire()).toBe(true)
    expect(JSON.parse(readFileSync(a.path, 'utf8'))).toMatchObject({ pid: 100 })
    expect(readdirSync(dir)).toEqual(['mgr.lock'])
  })

  it('a leftover takeover mutex of a dead daemon does not block takeover forever', () => {
    writeFileSync(join(dir, 'mgr.lock'), JSON.stringify({ pid: 999, at: 'x' }))
    writeFileSync(join(dir, 'mgr.lock.takeover'), JSON.stringify({ pid: 998, at: 'x' }))
    const logs: string[] = []
    const b = createSelfWatchLock('mgr', { dir, pid: 200, isAlive: alive([200]), log: (m) => logs.push(m) })
    expect(b.tryAcquire()).toBe(true)
    expect(logs.some((l) => l.includes('leftover takeover mutex'))).toBe(true)
    expect(readdirSync(dir)).toEqual(['mgr.lock'])
  })

  it('a fresh takeover mutex of a LIVE daemon makes others back off', () => {
    writeFileSync(join(dir, 'mgr.lock'), JSON.stringify({ pid: 999, at: 'x' }))
    writeFileSync(join(dir, 'mgr.lock.takeover'), JSON.stringify({ pid: 100, at: 'x' }))
    const b = createSelfWatchLock('mgr', { dir, pid: 200, isAlive: alive([100, 200]) })
    expect(b.tryAcquire()).toBe(false)
  })

  it('never acquires while another daemon explicitly watches the session', () => {
    const b = createSelfWatchLock('mgr', { dir, pid: 200, isWatchedElsewhere: () => true })
    expect(b.tryAcquire()).toBe(false)
    expect(existsSync(b.path)).toBe(false)
  })

  it('release does not delete a lock now owned by someone else', () => {
    const a = createSelfWatchLock('mgr', { dir, pid: 100, isAlive: alive([100, 200]) })
    a.tryAcquire()
    writeFileSync(a.path, JSON.stringify({ pid: 200, at: 'x' })) // replaced behind a's back
    a.release()
    expect(JSON.parse(readFileSync(a.path, 'utf8')).pid).toBe(200)
  })

  it('holder notices it lost the lock on the next tryAcquire', () => {
    const a = createSelfWatchLock('mgr', { dir, pid: 100, isAlive: alive([100, 200]) })
    a.tryAcquire()
    writeFileSync(a.path, JSON.stringify({ pid: 200, at: 'x' }))
    expect(a.tryAcquire()).toBe(false)
    expect(a.held()).toBe(false)
  })
})

describe('selfWatchLock — QA MED-6 stale takeover race', () => {
  const stale = () => writeFileSync(join(dir, 'mgr.lock'), JSON.stringify({ pid: 999, at: 'x' }))
  const owner = () => JSON.parse(readFileSync(join(dir, 'mgr.lock'), 'utf8')).pid

  it('A and B both saw the stale lock; A takes over first → B must NOT also hold (QA probe: A.held=B.held=true)', () => {
    stale()
    const a = createSelfWatchLock('mgr', { dir, pid: 100, isAlive: alive([100, 200]) })
    const b = createSelfWatchLock('mgr', {
      dir, pid: 200, isAlive: alive([100, 200]),
      // B has read the stale owner; before B acts, A completes its takeover.
      beforeTakeover: () => { expect(a.tryAcquire()).toBe(true) },
    })
    expect(b.tryAcquire()).toBe(false)
    expect(a.held()).toBe(true)
    expect(b.held()).toBe(false)
    expect(owner()).toBe(100) // A's lock untouched
    expect(readdirSync(dir)).toEqual(['mgr.lock']) // no mutex / temp leftovers
  })

  it('stale file removed by the other daemon before our takeover → single winner via link()', () => {
    stale()
    const a = createSelfWatchLock('mgr', { dir, pid: 100, isAlive: alive([100, 200]) })
    const b = createSelfWatchLock('mgr', {
      dir, pid: 200, isAlive: alive([100, 200]),
      beforeTakeover: () => { rmSync(join(dir, 'mgr.lock')) }, // removed, not yet re-created
    })
    expect(b.tryAcquire()).toBe(true)
    expect(a.tryAcquire()).toBe(false) // A's create now loses
    expect(owner()).toBe(200)
  })

  it('a holder that lost its lock notices on re-validation and drops it', () => {
    const a = createSelfWatchLock('mgr', { dir, pid: 100, isAlive: alive([100, 200]) })
    a.tryAcquire()
    writeFileSync(join(dir, 'mgr.lock'), JSON.stringify({ pid: 200, at: 'x' }))
    expect(a.tryAcquire()).toBe(false)
    expect(a.held()).toBe(false)
  })

  it('failures are logged, not swallowed', () => {
    const logs: string[] = []
    const blocker = join(dir, 'not-a-dir')
    writeFileSync(blocker, 'x') // mkdir under a file fails
    const l = createSelfWatchLock('mgr', { dir: join(blocker, 'sub'), pid: 1, log: (m) => logs.push(m) })
    expect(l.tryAcquire()).toBe(false)
    expect(logs[0]).toMatch(/\[SELF-WATCH\] mgr: acquire failed/)
  })
})

describe('selfWatchController', () => {
  it('re-validates while active: lock lost → monitor stopped, status standby', () => {
    const lock = createSelfWatchLock('mgr', { dir, pid: 100, isAlive: alive([100, 200]) })
    const m = { start: vi.fn(async () => {}), stop: vi.fn() }
    const onChange = vi.fn()
    const c = createSelfWatchController({ lock, build: () => m, onChange })
    c.tick()
    expect(c.status()).toBe('active')
    writeFileSync(lock.path, JSON.stringify({ pid: 200, at: 'x' }))
    c.tick()
    expect(m.stop).toHaveBeenCalled()
    expect(c.status()).toBe('standby')
    expect(onChange).toHaveBeenLastCalledWith('standby')
  })

  it('start() rejection releases the lock so another daemon can take over', async () => {
    const lock = createSelfWatchLock('mgr', { dir, pid: 100, isAlive: alive([100]) })
    const m = { start: vi.fn(async () => { throw new Error('server down') }), stop: vi.fn() }
    const errors: string[] = []
    const c = createSelfWatchController({ lock, build: () => m, error: (e) => errors.push(e) })
    c.tick()
    await new Promise((r) => setTimeout(r, 0))
    expect(errors.some((e) => /start failed: server down — releasing the lock/.test(e))).toBe(true)
    expect(c.status()).toBe('standby')
    expect(existsSync(lock.path)).toBe(false)
  })
})

describe('selfWatchController (basics)', () => {
  const fakeMonitor = () => ({ start: vi.fn(async () => {}), stop: vi.fn() })

  it('builds and starts the approve-only monitor for the manager once the lock is acquired', () => {
    const lock = createSelfWatchLock('mgr', { dir, pid: 100, isAlive: alive([100]) })
    const m = fakeMonitor()
    const build = vi.fn(() => m)
    const onChange = vi.fn()
    const c = createSelfWatchController({ lock, build, onChange })
    expect(c.status()).toBe('standby')
    c.tick()
    expect(build).toHaveBeenCalledWith(['mgr'])
    expect(m.start).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('active')
    expect(c.status()).toBe('active')
    c.tick() // no second monitor
    expect(build).toHaveBeenCalledTimes(1)
  })

  it('stays standby while another daemon holds the lock, takes over after it releases', () => {
    const other = createSelfWatchLock('mgr', { dir, pid: 200, isAlive: alive([100, 200]) })
    other.tryAcquire()
    const lock = createSelfWatchLock('mgr', { dir, pid: 100, isAlive: alive([100, 200]) })
    const build = vi.fn(() => fakeMonitor())
    const c = createSelfWatchController({ lock, build })
    c.tick()
    expect(build).not.toHaveBeenCalled()
    expect(c.status()).toBe('standby')
    other.release() // previous holder shut down
    c.tick()
    expect(build).toHaveBeenCalledTimes(1)
    expect(c.status()).toBe('active')
  })

  it('stop() stops the monitor, releases the lock and ignores later ticks', () => {
    const lock = createSelfWatchLock('mgr', { dir, pid: 100, isAlive: alive([100]) })
    const m = fakeMonitor()
    const build = vi.fn(() => m)
    const c = createSelfWatchController({ lock, build })
    c.tick()
    c.stop()
    expect(m.stop).toHaveBeenCalled()
    expect(existsSync(lock.path)).toBe(false)
    c.tick()
    expect(build).toHaveBeenCalledTimes(1)
  })

  it('a build failure releases the lock and reports the error', () => {
    const lock = createSelfWatchLock('mgr', { dir, pid: 100, isAlive: alive([100]) })
    const errors: string[] = []
    const c = createSelfWatchController({ lock, build: () => { throw new Error('boom') }, error: (m) => errors.push(m) })
    c.tick()
    expect(errors[0]).toMatch(/boom/)
    expect(c.status()).toBe('standby')
    expect(existsSync(lock.path)).toBe(false)
  })
})

describe('B1 (2026-10-24): explicit watch of a self-watched manager', () => {
  const fakeMonitor = () => {
    const m = { started: 0, stopped: 0, async start() { m.started++ }, stop() { m.stopped++ } }
    return m
  }

  it('(a) active self-watch yields when another daemon starts watching the manager explicitly, and resumes after it stops', async () => {
    let explicitElsewhere = false
    const lock = createSelfWatchLock('mgr', { dir, pid: 100, isAlive: alive([100]), isWatchedElsewhere: () => explicitElsewhere })
    const m = fakeMonitor()
    const changes: string[] = []
    const c = createSelfWatchController({ lock, build: () => m, onChange: (s) => changes.push(s) })
    c.tick()
    await Promise.resolve()
    expect(c.status()).toBe('active')
    expect(existsSync(lock.path)).toBe(true)

    explicitElsewhere = true // `smon watch mgr -n X` started in another daemon
    c.tick()
    expect(c.status()).toBe('standby')
    expect(m.stopped).toBe(1)
    expect(lock.held()).toBe(false)
    expect(existsSync(lock.path)).toBe(false) // released, not just abandoned
    c.tick()
    expect(c.status()).toBe('standby') // stays back while the explicit watch runs

    explicitElsewhere = false // explicit daemon stopped
    c.tick()
    expect(c.status()).toBe('active')
    expect(changes).toEqual(['active', 'standby', 'active'])
    c.stop()
  })
})
