import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawn } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { acquireInputLock, lockPath, LockTimeout, STALE_MS } from './inputLock.js'

let dir: string
let env: NodeJS.ProcessEnv
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ist-msg-cli-lock-'))
  env = { IST_MESSENGER_LOCK_DIR: dir }
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const opts = (o: Partial<Parameters<typeof acquireInputLock>[1]> = {}) => ({ timeoutMs: 300, cmd: 'key', env, ...o })

describe('inputLock', () => {
  it('path: <dir>/<tmuxSession>.lock, unsafe characters replaced', () => {
    expect(lockPath('ist--msg-mgr', env)).toBe(join(dir, 'ist--msg-mgr.lock'))
    expect(lockPath('a/b c', env)).toBe(join(dir, 'a_b_c.lock'))
  })

  it('free → acquired at once with {pid,cmd,ts}; release removes it', async () => {
    const l = await acquireInputLock('s', opts())
    expect(l.waitMs).toBeLessThan(50)
    expect(JSON.parse(readFileSync(l.path, 'utf-8'))).toMatchObject({ pid: process.pid, cmd: 'key' })
    l.release()
    expect(existsSync(l.path)).toBe(false)
  })

  it('held by a live process → LockTimeout after timeoutMs with the holder', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)'])
    try {
      writeFileSync(lockPath('s', env), JSON.stringify({ pid: child.pid, cmd: 'send', ts: Date.now() }))
      const t0 = Date.now()
      const e = await acquireInputLock('s', opts({ timeoutMs: 200 })).catch((x) => x)
      expect(e).toBeInstanceOf(LockTimeout)
      expect(e.holder).toMatchObject({ pid: child.pid, cmd: 'send' })
      expect(Date.now() - t0).toBeGreaterThanOrEqual(200)
    } finally {
      child.kill()
    }
  })

  it('waits for a release and then gets it (lockWaitMs > 0)', async () => {
    const a = await acquireInputLock('s', opts())
    setTimeout(() => a.release(), 150)
    const b = await acquireInputLock('s', opts({ timeoutMs: 2000 }))
    expect(b.waitMs).toBeGreaterThanOrEqual(100)
    b.release()
  })

  it('holder pid is dead → reclaimed', async () => {
    const child = spawn(process.execPath, ['-e', ''])
    await new Promise((r) => child.on('exit', r))
    writeFileSync(lockPath('s', env), JSON.stringify({ pid: child.pid, cmd: 'key', ts: Date.now() }))
    const l = await acquireInputLock('s', opts())
    expect(JSON.parse(readFileSync(l.path, 'utf-8')).pid).toBe(process.pid)
    l.release()
  })

  it('older than STALE_MS → reclaimed even if the pid is alive', async () => {
    writeFileSync(lockPath('s', env), JSON.stringify({ pid: process.ppid, cmd: 'send', ts: Date.now() - STALE_MS - 1000 }))
    const l = await acquireInputLock('s', opts())
    l.release()
  })

  it('unreadable lock file: held while fresh, reclaimed when its mtime is old', async () => {
    const p = lockPath('s', env)
    writeFileSync(p, '')
    expect(await acquireInputLock('s', opts({ timeoutMs: 150 })).catch((x) => x)).toBeInstanceOf(LockTimeout)
    const old = (Date.now() - 10_000) / 1000
    utimesSync(p, old, old)
    const l = await acquireInputLock('s', opts())
    l.release()
  })

  it('release never removes a lock that someone else holds now', async () => {
    const a = await acquireInputLock('s', opts())
    writeFileSync(a.path, JSON.stringify({ pid: process.ppid, cmd: 'other', ts: Date.now() })) // taken over
    a.release()
    expect(existsSync(a.path)).toBe(true)
  })
})
