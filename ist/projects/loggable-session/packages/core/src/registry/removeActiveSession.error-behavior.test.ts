/**
 * ERROR-BEHAVIOR LOCK — FileSystemRegistry.removeActiveSession process cleanup (gate 5).
 *
 * Pinned BEFORE replacing the `pkill -f 'node.*<session>'` safeguard with recorded-pid cleanup.
 * For every failure mode the call must not throw, must continue, and must remove the record:
 *   nothing to kill (no processor_pid)      → resolves, record removed
 *   recorded pid already exited (ESRCH)      → resolves, record removed
 *   recorded pid not ours (EPERM, pid 1)     → resolves, record removed, pid 1 untouched
 * No tmux involved (registry level); tmux_session names are unique and match no real session.
 * Temp dirs: own mkdtemp only (rmOwnTempDir).
 */
import { describe, it, expect, afterAll } from 'vitest'
import { spawn } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { FileSystemRegistry } from './FileSystemRegistry'
import { isolateTmux, rmOwnTempDir } from '../test-support/test-cleanup'
import { LoggableSession } from '../LoggableSession'
import type { ActiveSession } from '../types'

// stop() probes tmux (has-session) → isolated server only (README "real-tmux 시험 주의").
const iso = isolateTmux()

const PREFIX = 'ist-rmactive-'
const base = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX))
const registry = new FileSystemRegistry({ basePath: base, prefix: 'lgrm' })
registry.initAppDir()
afterAll(async () => {
  rmOwnTempDir(base, PREFIX)
  await iso.teardown()
})

const tag = `lgrm${process.pid}`
function record(name: string, extra: Partial<ActiveSession> = {}): void {
  registry.saveActiveSession(name, {
    tmux_session: `${tag}-${name}-nosuchsession`,
    log_dir: path.join(base, 'logs', name),
    started_at: new Date().toISOString(),
    current_log_file: 'x.txt',
    current_timestamp: 'x',
    ...extra,
  })
}
const recordPath = (name: string) => path.join(registry.getSessionsDir(), `${name}.json`)

/** A pid that has certainly exited: spawn a trivial child and wait for its exit. */
async function deadPid(): Promise<number> {
  const c = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  const pid = c.pid!
  await new Promise((r) => c.once('exit', r))
  return pid
}

describe('removeActiveSession — failure modes keep going and remove the record', () => {
  it('nothing to kill (no processor_pid)', () => {
    record('none')
    expect(() => registry.removeActiveSession('none', { silent: true })).not.toThrow()
    expect(fs.existsSync(recordPath('none'))).toBe(false)
  })

  it('recorded pid already exited', async () => {
    record('dead', { processor_pid: await deadPid() })
    expect(() => registry.removeActiveSession('dead', { silent: true })).not.toThrow()
    expect(fs.existsSync(recordPath('dead'))).toBe(false)
  })

  it('recorded pid not ours (EPERM: pid 1)', () => {
    record('eperm', { processor_pid: 1 })
    expect(() => registry.removeActiveSession('eperm', { silent: true })).not.toThrow()
    expect(fs.existsSync(recordPath('eperm'))).toBe(false)
    expect(() => process.kill(1, 0)).not.toThrow(/ESRCH/) // pid 1 still exists (EPERM or ok)
  })

  it('no record at all → no-op, no throw', () => {
    expect(() => registry.removeActiveSession('never-saved', { silent: true })).not.toThrow()
  })
})

describe('LoggableSession.stop — cleanup failure modes do not abort stop()', () => {
  it('session gone + recorded pid already exited → resolves, record removed', async () => {
    record('stopdead', { processor_pid: await deadPid() })
    await expect(new LoggableSession('stopdead', registry).stop()).resolves.toBeUndefined()
    expect(fs.existsSync(recordPath('stopdead'))).toBe(false)
  })

  it('session gone + recorded pid not ours (pid 1) → resolves, record removed', async () => {
    record('stopeperm', { processor_pid: 1 })
    await expect(new LoggableSession('stopeperm', registry).stop()).resolves.toBeUndefined()
    expect(fs.existsSync(recordPath('stopeperm'))).toBe(false)
  })

  it('no record → rejects "not found" (unchanged)', async () => {
    await expect(new LoggableSession('stopnone', registry).stop()).rejects.toThrow(/not found/)
  })
})
