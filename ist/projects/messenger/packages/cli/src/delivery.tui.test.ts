/**
 * `imessenger send` (built dist/cli.js) against a fake Claude-like TUI in REAL tmux
 * sessions. Checks the exit code, stdout/stderr and the event-log line for the
 * send-retry ≥0.4 outcomes. Fixture copied from @ist/send-retry tests/fixtures/fake-tui.mjs.
 *
 * Skipped when: SKIP_E2E=1, no tmux, no build, or installed @ist/send-retry < 0.4.
 * Sessions are named cli-tui-test-<pid>-<n> and killed after each test. The event log
 * goes to a temp dir; the detector server is unreachable (screen check only).
 */
import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest'
import { execFileSync, spawnSync } from 'child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

const ROOT = resolve(__dirname, '..')
const CLI = join(ROOT, 'dist', 'cli.js')
const FAKE = join(ROOT, 'test', 'fixtures', 'fake-tui.mjs')

function sendRetryVersion(): string | null {
  try {
    return JSON.parse(readFileSync(join(ROOT, 'node_modules', '@ist', 'send-retry', 'package.json'), 'utf-8')).version
  } catch {
    return null
  }
}
function hasTmux(): boolean {
  try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true } catch { return false }
}
const srv = sendRetryVersion()
const minor = (v: string | null) => (v && Number(v.split('.')[0]) === 0 ? Number(v.split('.')[1]) : 99)
const BASE_SKIP = process.env.SKIP_E2E === '1' || !hasTmux() || !existsSync(CLI) || !srv
const SKIP = BASE_SKIP || minor(srv) < 4
/** submit needs send-retry ≥0.5 (submitIfBox) */
const SKIP_SUBMIT = BASE_SKIP || minor(srv) < 5

let seq = 0
const live: string[] = []
let home: string
let logDir: string

/** Isolated tmux server (-L): test sessions never touch the user's default server. */
const SOCK = `cli-tui-test-${process.pid}`
const tx = (args: string[], opts: Parameters<typeof execFileSync>[2] = {}) => execFileSync('tmux', ['-L', SOCK, ...args], opts)
let bin: string

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'ist-msg-cli-tui-'))
  logDir = join(home, 'log')
  // `tmux` first on the CLI's PATH: the same binary on the isolated server
  const real = execFileSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf-8' }).trim()
  bin = join(home, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'tmux'), `#!/bin/sh\nexec "${real}" -L "${SOCK}" "$@"\n`)
  chmodSync(join(bin, 'tmux'), 0o755)
})
afterAll(() => {
  try { tx(['kill-server'], { stdio: 'ignore' }) } catch { /* not running */ }
  rmSync(home, { recursive: true, force: true })
})
afterEach(() => {
  while (live.length) {
    try { tx(['kill-session', '-t', `=${live.pop()}`], { stdio: 'ignore' }) } catch { /* ignore */ }
  }
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const capture = (name: string) => tx(['capture-pane', '-p', '-t', `=${name}:`], { encoding: 'utf-8' }) as string

async function startTui(mode: string, env: Record<string, string | number> = {}): Promise<string> {
  const name = `cli-tui-test-${process.pid}-${++seq}`
  const vars = Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' ')
  tx(['new-session', '-d', '-s', name, '-x', '140', '-y', '45',
    `FAKE_TUI_MODE=${mode} ${vars} exec node ${FAKE}`])
  live.push(name)
  for (let i = 0; i < 50 && !capture(name).includes('❯'); i++) await sleep(100)
  // Let the session age past the young-session stability wait a little
  await sleep(300)
  return name
}

function send(name: string, text: string) {
  return run(['send', name, text])
}

function submit(name: string, text: string) {
  return run(['submit', name, '--text-stdin', '--json'], text)
}

/** Put text into the fake TUI's input box (bracketed paste, no Enter). */
async function pasteOnly(name: string, text: string) {
  const buf = `cli-tui-${process.pid}-${seq}`
  tx(['set-buffer', '-b', buf, '--', text])
  tx(['paste-buffer', '-p', '-d', '-b', buf, '-t', `=${name}:`])
  await sleep(400)
}

/** Lines between the two rules = the fake TUI's input box. */
function boxText(name: string): string {
  const lines = capture(name).split('\n')
  const rules = lines.map((l, i) => (/^─{10,}/.test(l) ? i : -1)).filter((i) => i >= 0)
  if (rules.length < 2) return ''
  return lines.slice(rules[rules.length - 2] + 1, rules[rules.length - 1]).join('\n').replace(/^❯ ?/, '').trim()
}

function run(args: string[], input?: string) {
  for (const f of existsSync(logDir) ? readdirSync(logDir) : []) rmSync(join(logDir, f))
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    DETECTION_SERVER: 'ws://127.0.0.1:9',
    IST_MESSENGER_EVENTLOG: '1',
    IST_MESSENGER_EVENTLOG_DIR: logDir,
  }
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf-8', timeout: 60000, input: input ?? '' })
  const lines = (existsSync(logDir) ? readdirSync(logDir) : [])
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readFileSync(join(logDir, f), 'utf-8').split('\n').filter(Boolean))
    .map((l) => JSON.parse(l))
  return { code: r.status, out: r.stdout, err: r.stderr, lines }
}

describe.skipIf(SKIP)('send vs fake TUI (real tmux, send-retry ≥0.4)', () => {
  it('normal TUI → exit 0, Sent to, stage verified', async () => {
    const s = await startTui('normal')
    const r = send(s, 'cli-tui normal please reply OK')
    expect(r.code, r.err).toBe(0)
    expect(r.out).toContain(`Sent to ${s}`)
    expect(r.lines).toHaveLength(1)
    expect(r.lines[0]).toMatchObject({
      event: 'send', ok: true, stage: 'verified', method: 'observed', outcome: 'submitted', delivered: true,
    })
  }, 60000)

  it('send --file - : a 10KB message from stdin (beyond the Windows 8KB argv limit) → exit 0, verified', async () => {
    const s = await startTui('normal')
    const msg = 'cli-tui file please reply OK ' + 'abcdefghij'.repeat(1000)
    const r = run(['send', s, '--file', '-'], msg + '\n')
    expect(r.code, r.err).toBe(0)
    expect(r.lines[0]).toMatchObject({ event: 'send', ok: true, stage: 'verified', len: msg.length })
  }, 60000)

  it('first Enter ignored → no re-Enter (send-retry ≥0.5 fail-fast): exit 3 stuck; submit then delivers it', async () => {
    const s = await startTui('ignore-first-enter')
    const msg = 'cli-tui first-enter please reply OK'
    const r = send(s, msg)
    expect(r.code, r.err).toBe(3)
    expect(r.err).toContain('imessenger submit')
    expect(r.lines[0]).toMatchObject({ ok: false, reason: 'stuck', stage: 'typed', enterRetries: 0, keys: ['Enter'] })
    const sub = submit(s, msg)
    expect(sub.code, sub.err).toBe(0)
    expect(sub.lines[0]).toMatchObject({ event: 'submit', ok: true, outcome: 'submitted', keys: ['Enter'] })
  }, 60000)

  it('every Enter ignored → exit 3, Not delivered (stuck), no "Sent to"', async () => {
    const s = await startTui('ignore-all-enter')
    const r = send(s, 'cli-tui stuck please reply OK')
    expect(r.code, r.err).toBe(3)
    expect(r.out).not.toContain('Sent to')
    expect(r.err).toContain('Not delivered')
    expect(r.lines).toHaveLength(1)
    expect(r.lines[0]).toMatchObject({ ok: false, reason: 'stuck', stage: 'typed', delivered: false, outcome: 'stuck' })
  }, 90000)

  it.skipIf(SKIP_SUBMIT)('busy target (≥0.5): Enter queues the message → exit 0, "Queued at", stage sent, one Enter', async () => {
    const s = await startTui('normal', { FAKE_TUI_BUSY_MS: 60000, FAKE_TUI_QUEUE_DELAY_MS: 300 })
    const r = send(s, 'cli-tui busy please reply OK')
    expect(r.code, r.err).toBe(0)
    expect(r.out).toContain(`Queued at ${s} (target busy)`)
    expect(r.lines[0]).toMatchObject({ event: 'send', ok: true, outcome: 'queued', stage: 'sent', delivered: true, busy: true, keys: ['Enter'] })
    expect(capture(s)).toContain('ctrl+x ctrl+s to send now')
  }, 60000)

  it('stuck hint points to submit, not key --force', async () => {
    const s = await startTui('ignore-all-enter')
    const r = send(s, 'cli-tui hint please reply OK')
    expect(r.code).toBe(3)
    expect(r.err).toContain(`imessenger submit ${s} --text-stdin`)
    expect(r.err).not.toContain('--force')
  }, 90000)

  it('dialog open → refused by the CLI guard first (exit 5), nothing typed', async () => {
    const s = await startTui('dialog')
    const r = send(s, 'cli-tui dialog please reply OK')
    expect(r.code, r.err).toBe(5)
    expect(r.lines[0]).toMatchObject({ ok: false, reason: 'guard-blocked', dialog: true })
    expect(capture(s)).toContain('dialog-input: 0')
  }, 60000)
})

describe.skipIf(SKIP_SUBMIT)('submit vs fake TUI (real tmux, send-retry ≥0.5)', () => {
  const MSG = 'cli-tui submit please reply OK'
  const json = (out: string) => JSON.parse(out.trim().split('\n').at(-1)!)

  it('box holds exactly our text → Enter once, exit 0, verified, submitted to the transcript', async () => {
    const s = await startTui('normal')
    await pasteOnly(s, MSG)
    expect(boxText(s)).toContain(MSG)
    const r = submit(s, MSG)
    expect(r.code, r.err).toBe(0)
    expect(json(r.out)).toEqual({ outcome: 'submitted', boxState: 'ours', stage: 'verified', exit: 0, reason: null })
    expect(r.lines).toHaveLength(1)
    expect(r.lines[0]).toMatchObject({ event: 'submit', ok: true, outcome: 'submitted', stage: 'verified', keys: ['Enter'], len: MSG.length })
    expect(capture(s)).toContain(`> ${MSG}`)
    expect(boxText(s)).toBe('')
  }, 60000)

  it('Enter ignored → exit 3 stuck, text still in the box', async () => {
    const s = await startTui('ignore-all-enter')
    await pasteOnly(s, MSG)
    const r = submit(s, MSG)
    expect(r.code, r.err).toBe(3)
    expect(r.lines[0]).toMatchObject({ ok: false, reason: 'stuck', stage: 'typed', keys: ['Enter'] })
    expect(boxText(s)).toContain(MSG)
  }, 60000)

  it('empty box → exit 9 box-mismatch (empty), nothing pressed', async () => {
    const s = await startTui('normal')
    const r = submit(s, MSG)
    expect(r.code, r.err).toBe(9)
    expect(json(r.out)).toMatchObject({ outcome: 'mismatch', boxState: 'empty', exit: 9, reason: 'box-mismatch' })
    expect(r.lines[0]).toMatchObject({ ok: false, reason: 'box-mismatch', boxState: 'empty', keys: [] })
  }, 60000)

  it('other text in the box → exit 9 (other), the other text is not submitted', async () => {
    const s = await startTui('normal')
    await pasteOnly(s, 'something a human is typing')
    const r = submit(s, MSG)
    expect(r.code, r.err).toBe(9)
    expect(r.lines[0]).toMatchObject({ reason: 'box-mismatch', boxState: 'other', keys: [] })
    expect(boxText(s)).toContain('something a human is typing')
    expect(capture(s)).not.toContain('> something a human')
  }, 60000)

  it('our text + a human addition → exit 9 (extra), not submitted', async () => {
    const s = await startTui('normal')
    await pasteOnly(s, MSG)
    tx(['send-keys', '-t', `=${s}:`, '-l', ' and one more thing'])
    await sleep(400)
    const r = submit(s, MSG)
    expect(r.code, r.err).toBe(9)
    expect(r.lines[0]).toMatchObject({ reason: 'box-mismatch', boxState: 'extra', keys: [] })
    expect(boxText(s)).toContain('and one more thing')
  }, 60000)

  it('big paste shown as a "[Pasted text #N +k lines]" placeholder → still ours, submitted', async () => {
    const s = await startTui('normal,fold')
    const big = Array.from({ length: 30 }, (_, i) => `line ${i + 1} of a long cli-tui submit message ${'x'.repeat(20)}`).join('\n')
    await pasteOnly(s, big)
    expect(capture(s)).toMatch(/\[Pasted text #\d+ \+\d+ lines\]/)
    const r = submit(s, big)
    expect(r.code, r.err).toBe(0)
    expect(r.lines[0]).toMatchObject({ event: 'submit', ok: true, outcome: 'submitted', boxState: 'ours', len: big.length })
  }, 60000)

  it('busy target, our text in the box → one Enter → queued, exit 0, stage sent', async () => {
    const s = await startTui('normal', { FAKE_TUI_BUSY_MS: 60000, FAKE_TUI_QUEUE_DELAY_MS: 1500 })
    await pasteOnly(s, MSG)
    const r = submit(s, MSG)
    expect(r.code, r.err).toBe(0)
    expect(json(r.out)).toMatchObject({ outcome: 'queued', stage: 'sent', exit: 0, reason: null })
    expect(r.lines[0]).toMatchObject({ event: 'submit', ok: true, outcome: 'queued', stage: 'sent', busy: true, keys: ['Enter'] })
  }, 60000)

  it('dialog open → exit 5 dialog-open, 0 bytes reached the dialog', async () => {
    const s = await startTui('dialog')
    const r = submit(s, MSG)
    expect(r.code, r.err).toBe(5)
    expect(r.lines[0]).toMatchObject({ event: 'submit', ok: false, reason: 'dialog-open', dialog: true, keys: [] })
    expect(capture(s)).toContain('dialog-input: 0')
  }, 60000)
})
