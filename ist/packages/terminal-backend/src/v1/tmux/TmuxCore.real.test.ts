/**
 * v1 stage 2: TmuxCore against a REAL tmux — only on the per-worker ISOLATED server
 * (src/test-setup/isolate-tmux.testutil.ts). Cleanup via killSession.
 */
import { describe, it, expect, afterAll } from 'vitest'
import { execFileSync, execSync, spawn } from 'child_process'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { TmuxCore } from './TmuxCore.js'
import { SessionNotFoundError } from '../errors.js'

let hasTmuxServer = false
try {
  execSync('which tmux', { stdio: 'ignore' })
  hasTmuxServer = !process.env.TMUX && !!process.env.TMUX_TMPDIR
} catch {
  hasTmuxServer = false
}

const NORC_CAT = ['bash', '--norc', '--noprofile', '-c', 'stty -echo; cat']

async function waitFor(f: () => Promise<boolean> | boolean, ms = 15000): Promise<boolean> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (await f()) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return false
}

describe.skipIf(!hasTmuxServer)('TmuxCore — REAL tmux (isolated server)', () => {
  const b = new TmuxCore()
  const dir = mkdtempSync(join(tmpdir(), 'ist-v1-real-'))
  const made: string[] = []
  const create = async (name: string, argv = NORC_CAT, extra: object = {}) => {
    made.push(name)
    return b.createSession(name, { argv, ...extra })
  }
  afterAll(async () => {
    for (const n of made) await b.killSession(n).catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  })

  it('create → info/list/has → rename → kill, with details and anchored names', async () => {
    const d = await create('v1life', NORC_CAT, { cwd: dir, size: { cols: 100, rows: 30 }, env: { V1_E: 'a b$x' } })
    expect(d).toMatchObject({ name: 'v1life', cwd: dir, size: { cols: 100, rows: 30 }, paneCount: 1 })
    expect(d.pid).toBeGreaterThan(0)
    expect(await b.hasSession('v1life')).toBe(true)
    expect(await b.hasSession('v1lif')).toBe(false) // anchored: no prefix match
    expect((await b.listSessions()).map((s) => s.name)).toContain('v1life')
    const env = readFileSync(`/proc/${d.pid}/environ`, 'utf8').split('\0')
    expect(env).toContain('V1_E=a b$x')
    await b.renameSession('v1life', 'v1life2')
    made.push('v1life2')
    expect(await b.hasSession('v1life')).toBe(false)
    expect(execFileSync('tmux', ['list-sessions', '-F', '#S'], { encoding: 'utf8' })).toContain('ist--v1life2')
    await b.killSession('v1life2')
    expect(await b.hasSession('v1life2')).toBe(false)
    expect(await b.killSession('v1life2').catch((e) => e)).toBeInstanceOf(SessionNotFoundError)
  })

  it('argv is single-quoted once: quotes, $, backticks, ; reach the process verbatim', async () => {
    const out = join(dir, 'argv.txt')
    const tricky = [`it's`, '$(id)', '`x`', 'a;', '"q"', '\\', '']
    await create('v1argv', ['bash', '--norc', '--noprofile', '-c', 'printf "%s\\n" "$@" > "$0"; sleep 30', out, ...tricky])
    expect(await waitFor(() => { try { return readFileSync(out, 'utf8').split('\n').length > tricky.length } catch { return false } })).toBe(true)
    expect(readFileSync(out, 'utf8')).toBe(tricky.map((t) => `${t}\n`).join(''))
  })

  it('input: pasteText (multi-line, one paste) / typeText (trailing ;) / pressKeys', async () => {
    await create('v1in')
    await b.pasteText('v1in', 'p1\np2;', { submit: true })
    await b.typeText('v1in', 'hello;;')
    await b.pressKeys('v1in', ['Enter'])
    await b.typeText('v1in', 'k')
    await b.pressKeys('v1in', [';', 'Enter'])
    const ok = await waitFor(async () => {
      const lines = (await b.capture('v1in')).text.split('\n')
      return lines.includes('p1') && lines.includes('p2;') && lines.includes('hello;;') && lines.includes('k;')
    })
    expect(ok, (await b.capture('v1in')).text).toBe(true)
  })

  it('capture options + G8 paneCount = panes of the CURRENT window only', async () => {
    await create('v1cap')
    execFileSync('tmux', ['split-window', '-d', '-t', '=ist--v1cap:', 'cat']) // 2 panes in window 0
    execFileSync('tmux', ['new-window', '-d', '-t', '=ist--v1cap:', 'cat']) // window 1, not active
    expect((await b.getSessionInfo('v1cap'))!.paneCount).toBe(2)
    expect((await b.listSessions()).find((s) => s.name === 'v1cap')!.paneCount).toBe(2)
    await b.typeText('v1cap', '\x1b[1mBOLD\x1b[0m')
    await b.pressKeys('v1cap', ['Enter'])
    expect(await waitFor(async () => (await b.capture('v1cap')).text.includes('BOLD'))).toBe(true)
    const c = await b.capture('v1cap', { ansi: true, history: 10, joinWrapped: true })
    expect(c.ansi).toContain('\x1b[1mBOLD')
    expect(c.text).not.toContain('\x1b')
  })

  it('transcript at create (raw) and start/stop', async () => {
    const f1 = join(dir, 'at create.log')
    await create('v1tr', ['bash', '--norc', '--noprofile', '-c', 'echo EARLY-OUT; cat'], { transcript: { file: f1, format: 'raw' } })
    expect(await waitFor(() => { try { return readFileSync(f1, 'utf8').includes('EARLY-OUT') } catch { return false } })).toBe(true)
    const f2 = join(dir, 'later.log')
    await create('v1tr2')
    await b.startTranscript('v1tr2', { file: f2, format: 'raw' })
    await b.typeText('v1tr2', 'LOGGED')
    await b.pressKeys('v1tr2', ['Enter'])
    expect(await waitFor(() => { try { return readFileSync(f2, 'utf8').includes('LOGGED') } catch { return false } })).toBe(true)
    await b.stopTranscript('v1tr2')
  })

  it('watch(screen) emits changes; stops with onError when the session dies', async () => {
    await create('v1w')
    const seen: string[] = []
    let ended: Error | undefined
    const h = b.watch('v1w', (s) => seen.push(s), { mode: 'screen', intervalMs: 50, onError: (e) => (ended = e) })
    await b.typeText('v1w', 'WATCHED')
    await b.pressKeys('v1w', ['Enter'])
    expect(await waitFor(() => seen.some((s) => s.includes('WATCHED')))).toBe(true)
    await b.killSession('v1w')
    expect(await waitFor(() => ended !== undefined)).toBe(true)
    expect(ended).toBeInstanceOf(SessionNotFoundError)
    h.stop()
  })

  it('identifyProcess: a process started inside the pane maps to its session (env markers ignored)', async () => {
    const pidFile = join(dir, 'child.pid')
    await create('v1id', ['bash', '--norc', '--noprofile', '-c', `sleep 30 & echo $! > ${pidFile}; wait`])
    expect(await waitFor(() => { try { return /\d+/.test(readFileSync(pidFile, 'utf8')) } catch { return false } })).toBe(true)
    const child = Number(readFileSync(pidFile, 'utf8').trim())
    expect(await b.identifyProcess(child)).toEqual({ session: 'v1id', via: 'process-tree' })
    // a process outside every pane (this test runner) → null, even with a forged marker
    const forged = spawn(process.execPath, ['-e', 'setTimeout(()=>{},5000)'], { env: { ...process.env, IST_SESSION_NAME: 'ist--v1id' } })
    try {
      expect(await b.identifyProcess(forged.pid!)).toBeNull()
    } finally {
      forged.kill()
    }
  })
})
