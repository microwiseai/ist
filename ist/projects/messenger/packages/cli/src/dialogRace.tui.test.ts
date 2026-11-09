/**
 * approve / approve-key / key vs a dialog that closes or changes between the guard and the
 * keys (real tmux, built dist/cli.js, fixture test/fixtures/dialog-tui.mjs).
 *
 * The race is made deterministic with a `tmux` wrapper first on PATH: it forwards everything
 * to the real tmux and counts `capture-pane` calls. Right after call #TRIGGER_AT (the guard's
 * screen check; call #1 is the CLI's start screen) it writes the action to the fixture's
 * control file and waits 200ms, so the dialog has closed/changed before the re-check.
 * The fixture counts every input byte: a refused run must leave "input-bytes: 0".
 *
 * Skipped with SKIP_E2E=1, without tmux, or without a build. Sessions: cli-dlg-test-<pid>-<n>.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { execFileSync, spawn, spawnSync } from 'child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

const ROOT = resolve(__dirname, '..')
const CLI = join(ROOT, 'dist', 'cli.js')
const FIXTURE = join(ROOT, 'test', 'fixtures', 'dialog-tui.mjs')

function realTmux(): string | null {
  try { return execFileSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf-8' }).trim() || null } catch { return null }
}
const REAL_TMUX = realTmux()
const SKIP = process.env.SKIP_E2E === '1' || !REAL_TMUX || !existsSync(CLI)
/** Isolated tmux server (-L): test sessions never touch the user's default server. */
const SOCK = `cli-dlg-test-${process.pid}`
const tx = (args: string[], opts: Parameters<typeof execFileSync>[2] = {}) =>
  execFileSync(REAL_TMUX!, ['-L', SOCK, ...args], opts)

let root: string
let bin: string
let logDir: string
let seq = 0
const live: string[] = []

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'ist-msg-cli-dlg-'))
  bin = join(root, 'bin')
  logDir = join(root, 'log')
  mkdirSync(bin)
  writeFileSync(join(bin, 'tmux'), `#!/bin/bash
if [ "$1" = capture-pane ] && [ -n "$WRAP_DIR" ]; then
  n=$(( $(cat "$WRAP_DIR/count" 2>/dev/null || echo 0) + 1 ))
  echo $n > "$WRAP_DIR/count"
  "${REAL_TMUX}" -L "${SOCK}" "$@"; rc=$?
  if [ "$n" = "$TRIGGER_AT" ]; then echo "$TRIGGER_ACTION" > "$WRAP_DIR/ctrl"; sleep 0.2; fi
  exit $rc
fi
exec "${REAL_TMUX}" -L "${SOCK}" "$@"
`)
  chmodSync(join(bin, 'tmux'), 0o755)
})
afterAll(() => {
  try { tx(['kill-server'], { stdio: 'ignore' }) } catch { /* not running */ }
  rmSync(root, { recursive: true, force: true })
})
afterEach(() => {
  while (live.length) {
    try { tx(['kill-session', '-t', `=${live.pop()}`], { stdio: 'ignore' }) } catch { /* ignore */ }
  }
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const capture = (s: string) => tx(['capture-pane', '-p', '-t', `=${s}:`], { encoding: 'utf-8' }) as string

async function start(mode = '', framed = false): Promise<{ s: string; dir: string }> {
  const s = `cli-dlg-test-${process.pid}-${++seq}`
  const dir = join(root, `w${seq}`)
  mkdirSync(dir)
  tx(['new-session', '-d', '-s', s, '-x', '140', '-y', '40',
    `FAKE_DIALOG_CTRL=${join(dir, 'ctrl')} FAKE_DIALOG_MODE=${mode} FAKE_DIALOG_FRAMED=${framed ? 1 : 0} exec node ${FIXTURE}`])
  live.push(s)
  for (let i = 0; i < 50 && !capture(s).includes('Do you want to proceed?'); i++) await sleep(100)
  return { s, dir }
}

function envFor(dir: string, trigger?: { at: number; action: 'close' | 'change' }, liveDir?: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: root,
    SMON_LIVE_DIR: liveDir ?? join(root, 'no-smon-live'),
    DETECTION_SERVER: 'ws://127.0.0.1:9',
    IST_MESSENGER_EVENTLOG: '1',
    IST_MESSENGER_EVENTLOG_DIR: logDir,
    WRAP_DIR: dir,
    TRIGGER_AT: trigger ? String(trigger.at) : '0',
    TRIGGER_ACTION: trigger?.action ?? '',
  }
}

function readLines() {
  return (existsSync(logDir) ? readdirSync(logDir) : [])
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readFileSync(join(logDir, f), 'utf-8').split('\n').filter(Boolean))
    .map((l) => JSON.parse(l))
}

/** Start a CLI process without waiting (for concurrent runs). */
function runAsync(args: string[], dir: string): Promise<{ code: number | null; err: string }> {
  return new Promise((res) => {
    const p = spawn(process.execPath, [CLI, ...args], { env: envFor(dir) })
    let err = ''
    p.stderr.on('data', (d) => { err += d })
    p.on('exit', (code) => res({ code, err }))
  })
}

function run(args: string[], dir: string, trigger?: { at: number; action: 'close' | 'change' }, liveDir?: string) {
  for (const f of existsSync(logDir) ? readdirSync(logDir) : []) rmSync(join(logDir, f))
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: root,
    SMON_LIVE_DIR: liveDir ?? join(root, 'no-smon-live'),
    DETECTION_SERVER: 'ws://127.0.0.1:9',
    IST_MESSENGER_EVENTLOG: '1',
    IST_MESSENGER_EVENTLOG_DIR: logDir,
    WRAP_DIR: dir,
    TRIGGER_AT: trigger ? String(trigger.at) : '0',
    TRIGGER_ACTION: trigger?.action ?? '',
  }
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf-8', timeout: 30000 })
  const lines = (existsSync(logDir) ? readdirSync(logDir) : [])
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readFileSync(join(logDir, f), 'utf-8').split('\n').filter(Boolean))
    .map((l) => JSON.parse(l))
  return { code: r.status, err: r.stderr, lines }
}

const bytes = (s: string) => Number(/input-bytes: (\d+)/.exec(capture(s))?.[1] ?? -1)
const enters = (s: string) => Number(/enters: (\d+)/.exec(capture(s))?.[1] ?? -1)

describe.skipIf(SKIP)('dialog re-check vs a real tmux race', () => {
  it('control: approve on an open numbered dialog → exit 0, exactly 1 byte (the digit, no Enter)', async () => {
    const { s, dir } = await start()
    const r = run(['approve', s], dir)
    expect(r.code, r.err).toBe(0)
    await sleep(200)
    expect(bytes(s)).toBe(1)
    expect(enters(s)).toBe(0)
    expect(capture(s)).toContain('answered: 1')
    expect(r.lines[0]).toMatchObject({ event: 'approve', ok: true, dialogRecheck: 'same', enterOmitted: true })
  }, 40000)

  for (const cmd of [['approve'], ['approve-key', 'y'], ['key', '1']]) {
    it(`${cmd[0]}: dialog closes after the guard → exit 7 dialog-closed, 0 bytes`, async () => {
      const { s, dir } = await start()
      // captures: #1-#2 stable start screen, #3 the guard, #4-#5 re-check
      const r = run([cmd[0], s, ...cmd.slice(1)], dir, { at: 3, action: 'close' })
      expect(r.code, r.err).toBe(7)
      await sleep(200)
      expect(capture(s)).not.toContain('Do you want to proceed?') // it really closed
      expect(bytes(s)).toBe(0)
      expect(r.lines).toHaveLength(1)
      expect(r.lines[0]).toMatchObject({ ok: false, reason: 'dialog-closed', dialogRecheck: 'closed' })
    }, 40000)

    it(`${cmd[0]}: a different dialog after the guard → exit 7 dialog-changed, 0 bytes`, async () => {
      const { s, dir } = await start()
      const r = run([cmd[0], s, ...cmd.slice(1)], dir, { at: 3, action: 'change' })
      expect(r.code, r.err).toBe(7)
      await sleep(200)
      expect(capture(s)).toContain('git push --force') // dialog B is up
      expect(bytes(s)).toBe(0)
      expect(r.lines[0]).toMatchObject({ ok: false, reason: 'dialog-changed', dialogRecheck: 'changed' })
    }, 40000)
  }

  it('two processes press 1 at the same time → the lock lets one through; exactly 1 byte reaches the session', async () => {
    const { s, dir } = await start()
    for (const f of existsSync(logDir) ? readdirSync(logDir) : []) rmSync(join(logDir, f))
    const [a, b] = await Promise.all([runAsync(['key', s, '1'], dir), runAsync(['key', s, '1'], dir)])
    await sleep(300)
    expect(bytes(s)).toBe(1)
    expect(capture(s)).toContain('answered: 1')
    expect([a.code, b.code].sort()).toEqual([0, 7])
    const lines = readLines()
    expect(lines).toHaveLength(2)
    const loser = lines.find((l) => l.ok === false)!
    expect(['no-dialog', 'dialog-closed']).toContain(loser.reason)
    const winner = lines.find((l) => l.ok === true)!
    expect(winner.lockWaitMs).toBeLessThan(50)
    expect(loser.lockWaitMs).toBeGreaterThan(winner.lockWaitMs)
  }, 40000)

  it('leftover: the dialog closes as the digit arrives → the digit is deleted from the box (BSpace), exit 7', async () => {
    const { s, dir } = await start('close-on-input')
    const r = run(['approve', s, '1'], dir)
    expect(r.code, r.err).toBe(7)
    await sleep(200)
    const screen = capture(s)
    expect(screen).toMatch(/❯ *\n/) // the box is empty again
    expect(screen).not.toContain('answered')
    expect(enters(s)).toBe(0)
    expect(r.lines[0]).toMatchObject({ event: 'approve', ok: false, reason: 'dialog-closed', cleanup: 'removed', keys: ['1', 'BSpace'] }) // 0.7.2: digit pressed as a key
  }, 40000)
})

/** smon live dir with one fresh file (this test process's pid is alive) */
function smonLive(sessions: unknown[]): string {
  const d = mkdtempSync(join(root, 'live-'))
  writeFileSync(join(d, `${process.pid}.json`), JSON.stringify({ schemaVersion: 1, pid: process.pid, startedAt: 1, lastUpdated: Date.now(), sessions }))
  return d
}

describe.skipIf(SKIP)('0.7.4 command checks vs real tmux (framed command dialog)', () => {
  it('key Down Enter: the dialog changes after Down → Enter never reaches the session (exit 7)', async () => {
    const { s, dir } = await start('', true)
    // captures: #1-#2 stable start, #3 guard, #4-#5 re-check; the change lands after #5, i.e. after
    // the re-check and before the check in front of Enter
    const r = run(['key', s, 'Down', 'Enter', '--expect', 'Yes'], dir, { at: 5, action: 'change' }, smonLive([]))
    expect(r.code, r.err).toBe(7)
    await sleep(200)
    expect(capture(s)).toContain('git push --force')
    expect(enters(s)).toBe(0)
    expect(r.lines[0]).toMatchObject({ ok: false, reason: 'dialog-changed', dialogConfirm: 'changed', keys: ['Down'] })
  }, 40000)

  it('key 1 --expect Yes --expect-command: another command with the same "Yes" → exit 8, 0 bytes', async () => {
    const { s, dir } = await start('', true)
    writeFileSync(join(dir, 'ctrl'), 'change')
    for (let i = 0; i < 50 && !capture(s).includes('git push --force'); i++) await sleep(50)
    const r = run(['key', s, '1', '--expect', 'Yes', '--expect-command', 'rm -rf build'], dir, undefined, smonLive([]))
    expect(r.code, r.err).toBe(8)
    expect(bytes(s)).toBe(0)
    expect(r.lines[0]).toMatchObject({ ok: false, reason: 'expect-command-mismatch' })
  }, 40000)

  it('escalated in smon live state → a non-approver caller gets exit 10, 0 bytes; Escape still closes it', async () => {
    const { s, dir } = await start('', true)
    const sig = execFileSync(process.execPath, [CLI, 'sig', 'rm -rf build'], { encoding: 'utf-8' }).trim()
    const live = smonLive([{ session: s, role: 'primary', state: 'waiting', waitingStatus: 'escalated',
      escalation: { at: 1, reason: 'r', file: null, delivery: 'delivered', id: 'x', verdict: 'uncertain', rule: null, target: 'rm -rf build', sig } }])
    const r = run(['key', s, '1', '--expect-command', 'rm -rf build'], dir, undefined, live)
    expect(r.code, r.err).toBe(10)
    expect(bytes(s)).toBe(0)
    expect(r.lines[0]).toMatchObject({ ok: false, reason: 'gate-not-approver', screenSig: sig, escalationId: 'x' })
    const e = run(['key', s, 'Escape'], dir, undefined, live)
    expect(e.code, e.err).toBe(0)
    expect(bytes(s)).toBe(1)
  }, 40000)

  it('smon down (no live file) + command dialog → non-approver exit 10 gate-no-live', async () => {
    const { s, dir } = await start('', true)
    const r = run(['key', s, '1'], dir)
    expect(r.code, r.err).toBe(10)
    expect(bytes(s)).toBe(0)
    expect(r.lines[0]).toMatchObject({ reason: 'gate-no-live', liveState: 'none' })
  }, 40000)
})
