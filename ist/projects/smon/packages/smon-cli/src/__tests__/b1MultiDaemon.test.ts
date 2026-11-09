/**
 * B1 integration (real processes, real ~/.ist/smon state files + self-watch lock
 * under a temp HOME): a daemon self-watching manager `mgr` must not make an
 * explicit `smon watch mgr …` fail as a duplicate, and must step back to standby
 * (lock released) while the explicit watch runs — then resume after it stops.
 * Explicit vs explicit is still refused; a manager-only daemon is still refused
 * while another daemon self-watches the manager.
 *
 * Each "daemon" is a node child process running the same modules smon watch uses
 * (state/index, selfWatchLock, selfWatchController); only the monitor itself is
 * a stub (no detection server).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, type ChildProcess } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { fileURLToPath } from 'url'

const mod = (p: string) => fileURLToPath(new URL(p, import.meta.url))
const STATE = mod('../state/index.ts')
const LOCK = mod('../cli/selfWatchLock.ts')
const CTRL = mod('../cli/selfWatchController.ts')

let home: string
let selfWatchJs: string
let explicitJs: string
const children: ChildProcess[] = []

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'smon-b1-'))
  selfWatchJs = join(home, 'selfwatch.mjs')
  explicitJs = join(home, 'explicit.mjs')
  // Self-watch daemon: lock + controller + state, ticking like the watch sync timer (fast here).
  writeFileSync(selfWatchJs, `
const [STATE, LOCK, CTRL, out] = process.argv.slice(2)
const st = await import(STATE)
const { createSelfWatchLock } = await import(LOCK)
const { createSelfWatchController } = await import(CTRL)
const { writeFileSync } = await import('fs')
const persist = (status) => {
  st.saveState({ sessions: status === 'active' ? ['mgr'] : [], notifySession: 'mgr', interval: 1500,
    roles: { primary: null, approve: [], selfWatch: { session: 'mgr', status } } })
  writeFileSync(out, status)
}
const c = createSelfWatchController({
  lock: createSelfWatchLock('mgr', { isWatchedElsewhere: (s) => st.isExplicitlyWatchedElsewhere(s) }),
  build: () => ({ async start() {}, stop() {} }),
  onChange: persist,
})
persist('standby')
c.tick()
setInterval(() => c.tick(), 150)
process.on('SIGTERM', () => { c.stop(); st.cleanupState(); process.exit(0) })
`)
  // Explicit watch launcher: the duplicate check smon watch runs before spawning, then (if allowed) the daemon's state.
  writeFileSync(explicitJs, `
const [STATE, out, explicitCsv, managerOnly] = process.argv.slice(2)
const st = await import(STATE)
const { writeFileSync } = await import('fs')
const explicit = explicitCsv ? explicitCsv.split(',') : []
const dups = st.findDuplicateWatchers(explicit, managerOnly || null)
writeFileSync(out, JSON.stringify(dups))
if (dups.length > 0) process.exit(1)
st.saveState({ sessions: explicit, notifySession: 'other-mgr', interval: 1500, roles: { primary: 'both', approve: [], selfWatch: null } })
process.on('SIGTERM', () => { st.cleanupState(); process.exit(0) })
setInterval(() => {}, 1000)
`)
})

afterAll(() => {
  for (const c of children) { try { c.kill('SIGKILL') } catch { /* gone */ } }
  rmSync(home, { recursive: true, force: true })
})

function start(script: string, args: string[]): ChildProcess {
  const p = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', script, ...args], {
    stdio: 'ignore', env: { ...process.env, HOME: home },
  })
  children.push(p)
  return p
}

async function until(cond: () => boolean, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return cond()
}

const read = (f: string): string => { try { return readFileSync(f, 'utf8') } catch { return '' } }
const lockPath = () => join(home, '.ist', 'smon', 'self-watch', 'mgr.lock')
const lockOwner = (): number | null => { try { return JSON.parse(readFileSync(lockPath(), 'utf8')).pid } catch { return null } }

/** Run the explicit launcher; resolves with its duplicate list once written. */
async function launch(name: string, explicit: string[], managerOnly = ''): Promise<{ dups: { session: string; pid: number }[]; proc: ChildProcess }> {
  const out = join(home, `${name}.json`)
  const proc = start(explicitJs, [STATE, out, explicit.join(','), managerOnly])
  await until(() => read(out) !== '')
  return { dups: JSON.parse(read(out)), proc }
}

describe('B1 multi-daemon (real processes)', () => {
  it('explicit watch over a self-watched manager: accepted, self-watch yields, resumes after; explicit vs explicit refused; manager-only refused', async () => {
    const swOut = join(home, 'sw.status')
    const sw = start(selfWatchJs, [STATE, LOCK, CTRL, swOut])
    expect(await until(() => read(swOut) === 'active')).toBe(true)
    expect(lockOwner()).toBe(sw.pid)

    // manager-only daemon for mgr while it is self-watched → still refused
    const mo = await launch('manager-only', [], 'mgr')
    expect(mo.dups).toEqual([{ session: 'mgr', pid: sw.pid }])

    // (a) explicit watch of mgr → NOT a duplicate (before the fix: "Duplicate monitoring detected", exit 1)
    const b = await launch('explicit-b', ['mgr'])
    expect(b.dups).toEqual([])
    // … and the self-watch daemon steps back: standby, lock released
    expect(await until(() => read(swOut) === 'standby')).toBe(true)
    expect(await until(() => lockOwner() !== sw.pid)).toBe(true)

    // (b) a second explicit watch of mgr → refused (explicit vs explicit)
    const c = await launch('explicit-c', ['mgr'])
    expect(c.dups).toEqual([{ session: 'mgr', pid: b.proc.pid }])

    // explicit daemon stops → self-watch resumes
    b.proc.kill('SIGTERM')
    expect(await until(() => read(swOut) === 'active')).toBe(true)
    expect(lockOwner()).toBe(sw.pid)
    expect(existsSync(lockPath())).toBe(true)
    sw.kill('SIGTERM')
  }, 30_000)
})
