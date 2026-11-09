/**
 * TmuxBackend input surfaces — REAL tmux + argv spy:
 *   (b) sendText {bracketed}  → `paste-buffer -p` (args identical to messenger/basic's _sendText)
 *   (c) sendKeys {literal}    → `send-keys -t <t> -l -- <text>` (identical to messenger
 *                               keyCommand.typeText)
 *   0.4.0 argv: shell metacharacters in ANY text/value never reach a shell.
 * Default (no opts) arguments are re-asserted against the legacy strings (real-bash oracle).
 */
import { describe, it, expect, afterAll } from 'vitest'
import { execSync } from 'child_process'
import { existsSync, unlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { TmuxBackend } from './TmuxBackend.js'
import { defaultExecutor, type CommandExecutor } from '../exec.js'
import { legacyArgv } from './legacyArgv.testutil.js'

let hasTmux = false
try {
  execSync('which tmux', { stdio: 'ignore' })
  hasTmux = true
} catch {
  hasTmux = false
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Pass-through spy recording [file, ...args] and really executing (execFile). */
function spy() {
  const calls: string[][] = []
  const exec: CommandExecutor = {
    async runArgv(file, args, options) {
      calls.push([file, ...args])
      return defaultExecutor.runArgv(file, args, options)
    },
  }
  return { exec, calls }
}

/** Recording-only executor (pure locks, no tmux needed). */
function recorder() {
  const calls: string[][] = []
  const exec: CommandExecutor = {
    async runArgv(f, a) {
      calls.push([f, ...a])
      return { stdout: '', stderr: '' }
    },
  }
  return { exec, calls }
}

function rawKill(name: string) {
  try {
    execSync(`tmux kill-session -t "=${name}" 2>/dev/null`, { stdio: 'ignore' })
  } catch {
    /* gone */
  }
}

/** messenger/basic convention (see basic/src/tmux.ts): `=name:` unquoted, no prefix. */
const MESSENGER = { prefix: '', exactMatch: true, quoteTarget: false, hasSessionRedirect: false } as const

/**
 * A pane app that echoes raw input visibly; optionally turns bracketed-paste mode on first.
 * Passed as caller shell syntax (quoteCommand follows quoteTarget:false) — one single-quoted word.
 */
function catApp(bracketedMode: boolean): string {
  const on = bracketedMode ? 'printf \\"\\033[?2004h\\"; ' : '' // no single quotes inside the '…' word
  return `'bash -c "${on}echo READY; stty raw -echo; exec cat -v"'`
}

async function waitCapture(b: TmuxBackend, name: string, needle: string, timeout = 15000): Promise<string> {
  const start = Date.now()
  for (;;) {
    const { content } = await b.capture({ session: name })
    if (content.includes(needle)) return content
    if (Date.now() - start > timeout) throw new Error(`timeout waiting for ${needle}; screen:\n${content}`)
    await sleep(50)
  }
}

describe('TmuxBackend sendText {bracketed} — pure argv locks', () => {
  it('bracketed → load-buffer + paste-buffer -p (messenger/basic legacy args)', async () => {
    const { exec, calls } = recorder()
    const b = new TmuxBackend({ ...MESSENGER, exec })
    await b.sendText({ session: 'ist--w1' }, 'hi', { bracketed: true })
    expect(calls).toHaveLength(2)
    const [, , , buf, tmp] = calls[0]
    expect(buf).toMatch(/^ist-\d+-\d+-\d+$/)
    expect(tmp).toMatch(/tmux-send-.+\.txt$/)
    expect(calls[0]).toEqual(legacyArgv(`tmux load-buffer -b "${buf}" "${tmp}"`))
    // messenger/basic _sendText:  tmux paste-buffer -p -b "${bufName}" -d -t =${sessionName}:
    expect(calls[1]).toEqual(legacyArgv(`tmux paste-buffer -p -b "${buf}" -d -t =ist--w1:`))
  })

  it('default / bracketed:false → paste-buffer WITHOUT -p (legacy args unchanged)', async () => {
    for (const opts of [undefined, { bracketed: false }]) {
      const { exec, calls } = recorder()
      const b = new TmuxBackend({ ...MESSENGER, exec })
      await b.sendText({ session: 'ist--w1' }, 'hi', opts)
      const buf = calls[0][3]
      expect(calls[1]).toEqual(legacyArgv(`tmux paste-buffer -b "${buf}" -d -t =ist--w1:`))
    }
  })
})

describe('TmuxBackend sendKeys {literal} — pure argv locks', () => {
  it('literal → send-keys -t <target> -l -- <text> (keyCommand.typeText identical)', async () => {
    const { exec, calls } = recorder()
    const b = new TmuxBackend({ ...MESSENGER, exec })
    await b.sendKeys({ session: 'ist--w1' }, 'Enter "q" $(x)', { literal: true })
    expect(calls).toEqual([['tmux', 'send-keys', '-t', '=ist--w1:', '-l', '--', 'Enter "q" $(x)']])
  })

  it('literal + enter → a second `send-keys -t <t> Enter`', async () => {
    const { exec, calls } = recorder()
    const b = new TmuxBackend({ exec }) // DEFAULT convention
    await b.sendKeys({ session: 'foo', window: 0, pane: 0 }, 'yes', { literal: true, enter: true })
    expect(calls).toEqual([
      ['tmux', 'send-keys', '-t', '=ist--foo:0.0', '-l', '--', 'yes'],
      ['tmux', 'send-keys', '-t', '=ist--foo:0.0', 'Enter'],
    ])
  })

  it('literal + asKeyName → throws; executor without runArgv → throws (never a shell fallback)', async () => {
    const { exec } = recorder()
    const b = new TmuxBackend({ exec })
    await expect(b.sendKeys({ session: 'foo' }, 'x', { literal: true, asKeyName: true })).rejects.toThrow(/mutually exclusive/)
    const shellOnly = { run: async () => ({ stdout: '', stderr: '' }) } as unknown as CommandExecutor
    const b2 = new TmuxBackend({ exec: shellOnly })
    await expect(b2.sendKeys({ session: 'foo' }, 'x', { literal: true })).rejects.toThrow(/runArgv/)
    await expect(b2.killSession({ session: 'foo' })).rejects.toThrow(/runArgv/)
  })
})

describe('TmuxBackend 0.4.0 argv — injection removed, legacy escaping preserved (pure)', () => {
  it('double-quoted tokens: `$()` / backticks are delivered literally (legacy shell evaluated them)', async () => {
    const { exec, calls } = recorder()
    const b = new TmuxBackend({ exec })
    await b.sendKeys({ session: 'foo', window: 0, pane: 0 }, 'a $(id) `id` $HOME')
    await b.setEnvironment({ session: 'foo' }, { K: '$(id)' })
    await b.renameWindow({ session: 'foo' }, 'w $(id)')
    expect(calls).toEqual([
      ['tmux', 'send-keys', '-t', '=ist--foo:0.0', 'a $(id) `id` $HOME'],
      ['tmux', 'set-environment', '-t', '=ist--foo', 'K', '$(id)'],
      ['tmux', 'rename-window', '-t', '=ist--foo', 'w $(id)'],
    ])
  })

  it('pre-escaped double-quote content (terminal-display style) unescapes exactly like the shell', async () => {
    const { exec, calls } = recorder()
    const b = new TmuxBackend({ exec })
    const preEscaped = 'a \\"b\\" \\$c \\`d\\` e\\\\f g\\h' // as a caller escapes for "…"
    await b.renameWindow({ session: 'foo' }, preEscaped)
    expect(calls[0]).toEqual(legacyArgv(`tmux rename-window -t "=ist--foo" "${preEscaped}"`))
  })

  it("loggable quoteCommand:false single-quoted command arg → the same word the shell produced", async () => {
    const { exec, calls } = recorder()
    const b = new TmuxBackend({ exec, prefix: '', quoteTarget: false, lifecycleAnchor: false, quoteCommand: false })
    // loggable shell-escape.ts tmuxCommandArg, reproduced: POSIX single-quote each argv element,
    // join, single-quote the whole (the '\'' idiom for embedded quotes).
    const sq = (s: string) => `'` + s.replace(/'/g, `'\\''`) + `'`
    const cmdArg = sq(['claude', "it's", '$X', 'a b'].map(sq).join(' '))
    await b.createSession('ist-demo', { command: cmdArg })
    expect(calls[0]).toEqual(legacyArgv(`tmux new-session -d -s ist-demo ${cmdArg}`))
  })

  it("capture/hasSession/getPaneSize with a shell-syntax name (quoteTarget:false) → legacy '' / false / null, no throw, nothing run", async () => {
    const { exec, calls } = recorder()
    const b = new TmuxBackend({ exec, prefix: '', exactMatch: false, quoteTarget: false }) // detector-agent convention
    for (const bad of ['x; touch /tmp/pwn', 'a(b)', 'q`id`', "it's", 'p|q']) {
      const cap = await b.capture({ session: bad, pane: '0' }, { ansi: true, lines: 10 })
      expect(cap).toMatchObject({ content: '', ansi: '', lineCount: 0 })
      expect(await b.hasSession({ session: bad })).toBe(false)
      expect(await b.getPaneSize({ session: bad })).toBeNull()
    }
    expect(calls).toEqual([]) // refused before execution
    // a normal name still captures through the same path
    await b.capture({ session: 'ok', pane: '0' })
    expect(calls).toEqual([['tmux', 'capture-pane', '-t', 'ok:0', '-p']])
  })

  it('unquoted caller syntax with a shell operator throws (no shell to run it, no fallback)', async () => {
    const { exec, calls } = recorder()
    const b = new TmuxBackend({ exec, prefix: '', quoteTarget: false })
    await expect(b.killSession({ session: 'x; touch /tmp/pwn' })).rejects.toThrow(/shell operator/)
    expect(calls).toEqual([])
  })
})

describe.skipIf(!hasTmux)('TmuxBackend input — REAL tmux behavior', () => {
  const ON = `ist--tbbp-on-${process.pid}`
  const OFF = `ist--tbbp-off-${process.pid}`
  const LIT = `ist--tblit-${process.pid}`
  const DQ = `ist--tbdq-${process.pid}`
  afterAll(() => [ON, OFF, LIT, DQ].forEach(rawKill))

  it('bracketed + app mode ON → one wrapped paste; embedded newlines stay inside (no per-line submit)', async () => {
    const { exec } = spy()
    const b = new TmuxBackend({ ...MESSENGER, exec })
    await b.createSession(ON, { command: catApp(true) })
    await waitCapture(b, ON, 'READY')
    await sleep(150)
    await b.sendText({ session: ON }, 'one\ntwo', { bracketed: true })
    // tmux replaces LF with CR inside the paste (cat -v: ^M) — all within ONE 200~/201~ pair.
    const screen = await waitCapture(b, ON, '[201~')
    expect(screen).toContain('^[[200~one^Mtwo^[[201~')
  })

  it('bracketed + app mode OFF → plain paste (tmux only brackets when the app asked)', async () => {
    const { exec } = spy()
    const b = new TmuxBackend({ ...MESSENGER, exec })
    await b.createSession(OFF, { command: catApp(false) })
    await waitCapture(b, OFF, 'READY')
    await sleep(150)
    await b.sendText({ session: OFF }, 'plainXY', { bracketed: true })
    const screen = await waitCapture(b, OFF, 'plainXY')
    expect(screen).not.toContain('[200~')
  })

  it('literal delivers shell metacharacters and key-name-like tokens verbatim — no injection', async () => {
    const marker = join(tmpdir(), `ilp${process.pid}`) // short: payload must fit one 80-col line
    try { unlinkSync(marker) } catch { /* none */ }
    const { exec } = spy()
    const b = new TmuxBackend({ ...MESSENGER, exec })
    await b.createSession(LIT, { command: catApp(false) })
    await waitCapture(b, LIT, 'READY')
    await sleep(150)
    const payload = `Enter $(touch ${marker}) "dq" 'sq' \`bt\` \\ END`
    await b.sendKeys({ session: LIT }, payload, { literal: true })
    const screen = await waitCapture(b, LIT, 'END')
    expect(screen).toContain(payload) // typed literally (incl. the word "Enter", no key press)
    expect(existsSync(marker)).toBe(false) // nothing was evaluated by a shell
  })

  it('DEFAULT double-quoted sendKeys with `$(…)`: delivered literally, NOT executed (0.3.x executed it)', async () => {
    const marker = join(tmpdir(), `idq${process.pid}`)
    try { unlinkSync(marker) } catch { /* none */ }
    const { exec } = spy()
    const b = new TmuxBackend({ exec, prefix: '' }) // default quoting: target + keys double-quoted
    await b.createSession(DQ, { command: 'cat -v' })
    await sleep(300)
    await b.sendKeys({ session: DQ, window: 0, pane: 0 }, `X$(touch ${marker})Y`, { enter: true })
    await waitCapture(b, DQ, 'Y')
    expect((await b.capture({ session: DQ })).content).toContain(`X$(touch ${marker})Y`)
    expect(existsSync(marker)).toBe(false)
  })
})
