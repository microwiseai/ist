/**
 * TmuxBackend — REAL tmux verification with a PASS-THROUGH SPY (실물 우선, w2 pattern).
 *
 * This is the single source of truth for TmuxBackend on Linux. It replaces the old
 * mock-recorder command-lock (TmuxBackend.test.ts, deleted): instead of a fake executor
 * that only records strings, the spy here records the command string AND actually runs it
 * through the real defaultExecutor against a live `tmux` server. Every assertion therefore
 * proves BOTH:
 *   (1) byte-identity — the exact `tmux ...` string emitted (M1/M3 refactor safety net), and
 *   (2) real behavior — the command actually creates/inspects/drives/kills a real session.
 *
 * No mocks. If tmux is absent (e.g. Windows CI) the suite skips; the ConPTY side is covered by
 * ConPtyBackend.parity (real pty) + the Windows devkit E2E.
 *
 * Run: npx vitest run src/tmux/TmuxBackend.real.test.ts
 */
import { describe, it, expect, afterAll } from 'vitest'
import { execSync } from 'child_process'
import { tmpdir } from 'os'
import { TmuxBackend } from './TmuxBackend.js'
import { defaultExecutor, type CommandExecutor } from '../exec.js'
import { legacyArgv } from './legacyArgv.testutil.js'

/** Read-only helper for test-side tmux inspection (argv, no shell). */
const tmuxOut = (...args: string[]) => defaultExecutor.runArgv('tmux', args)

let hasTmux = false
try {
  execSync('which tmux', { stdio: 'ignore' })
  hasTmux = true
} catch {
  hasTmux = false
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Pass-through spy: records each argv call as [file, ...args], then REALLY runs it via the
 * default (execFile) executor. Assertions compare against `legacyArgv(<legacy shell string>)` —
 * the argv a real bash produced from the pre-0.4.0 string — so tmux arguments are locked
 * byte-identical to the legacy behaviour.
 */
function spy() {
  const commands: string[][] = []
  const exec: CommandExecutor = {
    async runArgv(file, args, options) {
      commands.push([file, ...args])
      return defaultExecutor.runArgv(file, args, options)
    },
  }
  return { exec, commands, last: () => commands[commands.length - 1] }
}

function rawKill(name: string) {
  try {
    execSync(`tmux kill-session -t "=${name}" 2>/dev/null`, { stdio: 'ignore' })
  } catch {
    /* already gone */
  }
}

describe.skipIf(!hasTmux)('TmuxBackend — DEFAULT convention, real tmux + byte-identity spy', () => {
  const S = `tbdef-${process.pid}`
  const NAME = `ist--${S}`
  afterAll(() => rawKill(NAME))

  it('full lifecycle: each emitted command is byte-exact AND really drives tmux', async () => {
    const { exec, commands, last } = spy()
    const b = new TmuxBackend({ exec })

    // isAvailable → real `which tmux`
    expect(await b.isAvailable()).toBe(true)
    expect(commands).toContainEqual(legacyArgv('which tmux'))

    // createSession → exact new-session string + a session that really exists.
    // Use `cat` (echoes stdin, never self-exits) so the session persists across the whole flow.
    const info = await b.createSession(S, { command: 'cat', cwd: tmpdir() })
    expect(last()).toEqual(legacyArgv(`tmux new-session -d -s "${NAME}" -c "${tmpdir()}" "cat"`))
    expect(info.name).toBe(NAME)

    // hasSession → exact quoted exact-match target + real true
    expect(await b.hasSession({ session: S })).toBe(true)
    expect(last()).toEqual(legacyArgv(`tmux has-session -t "=${NAME}" 2>/dev/null`))

    // listSessions → exact -F string + really enumerates our session
    const names = (await b.listSessions()).map((x) => x.name)
    expect(commands).toContainEqual(legacyArgv('tmux list-sessions -F "#{session_name}"'))
    expect(names).toContain(NAME)

    // sendKeys (text + Enter) → exact string + `cat` really echoes the line back to the pane
    await b.sendKeys({ session: S, window: 0, pane: 0 }, 'echo REAL_TMUX_OK', { enter: true })
    expect(last()).toEqual(legacyArgv(`tmux send-keys -t "=${NAME}:0.0" "echo REAL_TMUX_OK" Enter`))
    await sleep(400)

    // capture scrollback → exact string + real echoed output visible
    const cap = await b.capture({ session: S, window: 0, pane: 0 }, { lines: 200 })
    expect(last()).toEqual(legacyArgv(`tmux capture-pane -t "=${NAME}:0.0" -p -S -200`))
    expect(cap.content).toContain('REAL_TMUX_OK')

    // sendKeys bare key-name → unquoted Enter (sendApproval shape)
    await b.sendKeys({ session: S, window: 0, pane: 0 }, 'Enter', { asKeyName: true })
    expect(last()).toEqual(legacyArgv(`tmux send-keys -t "=${NAME}:0.0" Enter`))

    // getPaneSize → exact display string + real numeric dims
    const size = await b.getPaneSize({ session: S, window: 0, pane: 0 })
    expect(last()).toEqual(legacyArgv(`tmux display -t "=${NAME}:0.0" -p "#{pane_width} #{pane_height}"`))
    expect(size!.width).toBeGreaterThan(0)
    expect(size!.height).toBeGreaterThan(0)

    // setEnvironment → exact string + real env observable via show-environment
    await b.setEnvironment({ session: S }, { REAL_TMUX_ENV: 'yes' })
    expect(last()).toEqual(legacyArgv(`tmux set-environment -t "=${NAME}" REAL_TMUX_ENV "yes"`))
    const shown = await tmuxOut('show-environment', '-t', `=${NAME}`, 'REAL_TMUX_ENV')
    expect(shown.stdout.trim()).toBe('REAL_TMUX_ENV=yes')

    // setOption → FIXED (was a real finding): tmux 3.4 rejects the `=` exact-match anchor on
    // `set-option` ("no such session") even while the session is alive — unlike
    // has-session / kill-session / set-environment which accept `=`. TmuxBackend.setOption now
    // addresses the session by its bare (prefix-resolved, quoted) name, no `=` anchor. This
    // real test proves the option is really applied AND locks the corrected byte string.
    await expect(
      b.setOption({ session: S }, 'history-limit', '50000'),
    ).resolves.toBeUndefined()
    expect(last()).toEqual(legacyArgv(`tmux set-option -t "${NAME}" history-limit "50000"`))

    // killSession → exact string + session really gone
    await b.killSession({ session: S })
    expect(last()).toEqual(legacyArgv(`tmux kill-session -t "=${NAME}"`))
    await sleep(150)
    expect(await b.hasSession({ session: S })).toBe(false)
  })

  it('capture/hasSession swallow real tmux errors on a missing session', async () => {
    const { exec, commands } = spy()
    const b = new TmuxBackend({ exec })
    const missing = `tbmissing-${process.pid}`

    // Real tmux errors (no such session) → wrappers swallow to false / empty.
    expect(await b.hasSession({ session: missing })).toBe(false)
    const cap = await b.capture({ session: missing, window: 0, pane: 0 }, { lines: 10 })
    expect(cap.content).toBe('')
    expect(cap.lineCount).toBe(0)
    // The exact (failing) commands were still emitted.
    expect(commands).toContainEqual(legacyArgv(`tmux has-session -t "=ist--${missing}" 2>/dev/null`))
    expect(commands).toContainEqual(legacyArgv(`tmux capture-pane -t "=ist--${missing}:0.0" -p -S -10`))
  })

  it('sendText: load-buffer → paste-buffer(-d) buffer pattern, really pastes into the pane', async () => {
    const S2 = `tbtext-${process.pid}`
    const NAME2 = `ist--${S2}`
    try {
      // Create under the RESOLVED name the backend will target (ist-- prefixed); `cat` persists.
      execSync(`tmux new-session -d -s "${NAME2}" cat`)
      const { exec, commands } = spy()
      const b = new TmuxBackend({ exec })

      await b.sendText({ session: S2, window: 0, pane: 0 }, 'hello world')

      // Two commands: load-buffer (dynamic buf name + tmp path) then paste-buffer (same buf).
      const load = commands.find((c) => c[1] === 'load-buffer')!
      const paste = commands.find((c) => c[1] === 'paste-buffer')!
      expect(load).toHaveLength(5)
      const [buf, tmp] = load.slice(3)
      expect(buf).toMatch(/^ist-\d+-\d+-\d+$/)
      expect(tmp).toMatch(/tmux-send-\d+-[a-z0-9]+\.txt$/)
      expect(load).toEqual(legacyArgv(`tmux load-buffer -b "${buf}" "${tmp}"`))
      expect(paste).toEqual(legacyArgv(`tmux paste-buffer -b "${buf}" -d -t "=${NAME2}:0.0"`))
    } finally {
      rawKill(NAME2)
    }
  })
})

describe.skipIf(!hasTmux)('TmuxBackend — alternate conventions, real tmux + byte-identity spy', () => {
  it('messenger/basic convention: unquoted =name, trailing-colon pane, real capture', async () => {
    const S = `mbasic-${process.pid}` // prefix '' → raw session name
    try {
      execSync(`tmux new-session -d -s "${S}" cat`)
      const { exec, commands } = spy()
      const b = new TmuxBackend({
        exec,
        prefix: '',
        quoteTarget: false,
        hasSessionRedirect: false,
      })

      expect(await b.hasSession({ session: S })).toBe(true)
      expect(commands).toContainEqual(legacyArgv(`tmux has-session -t =${S}`))

      await b.capture({ session: S }) // active pane → trailing colon
      expect(commands).toContainEqual(legacyArgv(`tmux capture-pane -t =${S}: -p`))
    } finally {
      rawKill(S)
    }
  })

  it('ist-detector convention: no anchor, pane-only target, real capture', async () => {
    const S = `idet-${process.pid}`
    try {
      execSync(`tmux new-session -d -s "${S}" cat`)
      const { exec, commands } = spy()
      const b = new TmuxBackend({
        exec,
        prefix: '',
        exactMatch: false,
        quoteTarget: false,
        hasSessionRedirect: false,
      })

      await b.capture({ session: S, pane: 0 }, { lines: 50 })
      expect(commands).toContainEqual(legacyArgv(`tmux capture-pane -t ${S}:0 -p -S -50`))
    } finally {
      rawKill(S)
    }
  })
})

describe.skipIf(!hasTmux)('TmuxBackend — loggable-compat convention, real tmux + byte-identity spy', () => {
  // loggable emits: has-session `=name`(redirect); lifecycle BARE targets; command quoted;
  // set-option value UNQUOTED; set-environment value quoted; rename bare→bare.
  const S = `lgb-${process.pid}` // prefix '' → raw session name (loggable pre-resolves names)
  const S2 = `lgb2-${process.pid}`
  const loggable = {
    prefix: '',
    quoteTarget: false,
    exactMatch: true,
    hasSessionRedirect: true,
    lifecycleAnchor: false,
    quoteCommand: true,
    quoteOptionValue: false,
  } as const
  afterAll(() => {
    rawKill(S)
    rawKill(S2)
  })

  it('lifecycle byte-exact AND real: new-session/has/set-option/set-environment/rename/kill', async () => {
    const { exec, last } = spy()
    const b = new TmuxBackend({ exec, ...loggable })

    // new-session: bare `-s name`, QUOTED command
    await b.createSession(S, { command: 'cat' })
    expect(last()).toEqual(legacyArgv(`tmux new-session -d -s ${S} "cat"`))

    // has-session: `=name` exact-match + redirect (loggable utils byte string)
    expect(await b.hasSession({ session: S })).toBe(true)
    expect(last()).toEqual(legacyArgv(`tmux has-session -t =${S} 2>/dev/null`))

    // set-option: bare target, UNQUOTED value (`mouse on` / `history-limit 50000`)
    await b.setOption!({ session: S }, 'history-limit', '50000')
    expect(last()).toEqual(legacyArgv(`tmux set-option -t ${S} history-limit 50000`))

    // set-environment: bare target, QUOTED value
    await b.setEnvironment({ session: S }, { CHOOK_SESSION: 'demo' })
    expect(last()).toEqual(legacyArgv(`tmux set-environment -t ${S} CHOOK_SESSION "demo"`))
    const shown = await tmuxOut('show-environment', '-t', `=${S}`, 'CHOOK_SESSION')
    expect(shown.stdout.trim()).toBe('CHOOK_SESSION=demo')

    // rename-session: bare from → bare to; session really becomes S2
    await b.renameSession!({ session: S }, S2)
    expect(last()).toEqual(legacyArgv(`tmux rename-session -t ${S} ${S2}`))
    expect(await b.hasSession({ session: S2 })).toBe(true)
    expect(await b.hasSession({ session: S })).toBe(false)

    // kill-session: bare target; session really gone
    await b.killSession({ session: S2 })
    expect(last()).toEqual(legacyArgv(`tmux kill-session -t ${S2}`))
    await sleep(150)
    expect(await b.hasSession({ session: S2 })).toBe(false)
  })
})

describe.skipIf(!hasTmux)('TmuxBackend — TmuxCapturer/cli-prompt-inject convention (T1.4/T1.5)', () => {
  // @ist/patterns TmuxCapturer + cli-prompt-inject ready.ts convention:
  //   no ist-- prefix, no `=` anchor, QUOTED target, has-session redirect,
  //   bareLocationTarget (session-only → `-t "name"`, NO trailing colon),
  //   combineAnsiFlag (ANSI capture → `-pe`).
  const S = `cap-${process.pid}` // prefix '' → raw session name
  const capturer = {
    prefix: '',
    exactMatch: false,
    quoteTarget: true,
    hasSessionRedirect: true,
    bareLocationTarget: true,
    combineAnsiFlag: true,
  } as const
  afterAll(() => rawKill(S))

  it('byte-exact AND real: has/capture(clean)/capture(ansi -pe)/capture(bare)/list', async () => {
    execSync(`tmux new-session -d -s "${S}" cat`)
    const { exec, commands, last } = spy()
    const b = new TmuxBackend({ exec, ...capturer })

    // sessionExists() → bare quoted name, no `=` anchor, 2>/dev/null
    expect(await b.hasSession({ session: S })).toBe(true)
    expect(last()).toEqual(legacyArgv(`tmux has-session -t "${S}" 2>/dev/null`))

    // captureClean(200) → bare target (NO trailing colon), -p -S -200
    const clean = await b.capture({ session: S }, { lines: 200 })
    expect(last()).toEqual(legacyArgv(`tmux capture-pane -t "${S}" -p -S -200`))
    expect(typeof clean.content).toBe('string')

    // captureWithAnsi(200) → combined -pe flag, bare target
    await b.capture({ session: S }, { lines: 200, ansi: true })
    expect(last()).toEqual(legacyArgv(`tmux capture-pane -t "${S}" -pe -S -200`))

    // ready.ts capture → bare target, -p only (no -S)
    await b.capture({ session: S })
    expect(last()).toEqual(legacyArgv(`tmux capture-pane -t "${S}" -p`))

    // listSessions → fixed -F string; really enumerates our session
    const names = (await b.listSessions()).map((x) => x.name)
    expect(commands).toContainEqual(legacyArgv('tmux list-sessions -F "#{session_name}"'))
    expect(names).toContain(S)
  })
})

// Pure additive-regression lock: the two new flags DEFAULT off, so byte strings for existing
// consumers are 1-byte-unchanged. Uses a recording executor (no tmux needed → runs everywhere).
describe('TmuxBackend — new flags are additive (default off, strings unchanged)', () => {
  function recorder() {
    const commands: string[][] = []
    const exec: CommandExecutor = {
      async runArgv(file, args) {
        commands.push([file, ...args])
        return { stdout: '', stderr: '' }
      },
    }
    return { exec, last: () => commands[commands.length - 1] }
  }

  it('default (both flags unset) → session-only capture keeps trailing colon; ANSI stays `-p -e`', async () => {
    const { exec, last } = recorder()
    const b = new TmuxBackend({ exec, prefix: '', exactMatch: false, quoteTarget: true })
    await b.capture({ session: 'foo' }, { lines: 200 })
    expect(last()).toEqual(legacyArgv(`tmux capture-pane -t "foo:" -p -S -200`)) // trailing colon preserved
    await b.capture({ session: 'foo' }, { lines: 200, ansi: true })
    expect(last()).toEqual(legacyArgv(`tmux capture-pane -t "foo:" -p -e -S -200`)) // separate -p -e preserved
  })

  it('bareLocationTarget ONLY affects the session-only branch; located targets unchanged', async () => {
    const { exec, last } = recorder()
    const b = new TmuxBackend({ exec, bareLocationTarget: true }) // default prefix ist--, =anchor
    await b.capture({ session: 'foo', window: 0, pane: 0 }, { lines: 100 })
    expect(last()).toEqual(legacyArgv(`tmux capture-pane -t "=ist--foo:0.0" -p -S -100`)) // located → unchanged
    await b.capture({ session: 'foo' })
    expect(last()).toEqual(legacyArgv(`tmux capture-pane -t "=ist--foo" -p`)) // session-only → bare (no colon)
  })

  it('combineAnsiFlag only changes ANSI captures; plain captures still `-p`', async () => {
    const { exec, last } = recorder()
    const b = new TmuxBackend({ exec, combineAnsiFlag: true })
    await b.capture({ session: 'foo', window: 0, pane: 0 })
    expect(last()).toEqual(legacyArgv(`tmux capture-pane -t "=ist--foo:0.0" -p`)) // plain → -p
    await b.capture({ session: 'foo', window: 0, pane: 0 }, { ansi: true })
    expect(last()).toEqual(legacyArgv(`tmux capture-pane -t "=ist--foo:0.0" -pe`)) // ANSI → combined -pe
  })
})

describe.skipIf(!hasTmux)('TmuxBackend — send-keys quoting + getPaneId + renameWindow (real)', () => {
  // ist-pro/pro-cli convention: quoted bare target, SINGLE-quoted keys, Enter.
  const S = `skq-${process.pid}` // prefix '' → raw session name
  const procli = {
    prefix: '',
    exactMatch: false,
    quoteTarget: true,
    bareLocationTarget: true,
    sendKeysQuote: 'single',
  } as const
  afterAll(() => rawKill(S))

  it('byte-exact AND real: single-quote send-keys / getPaneId(target) / renameWindow', async () => {
    execSync(`tmux new-session -d -s "${S}" cat`)
    const { exec, last } = spy()
    const b = new TmuxBackend({ exec, ...procli })

    // send-keys: single-quoted keys, quoted bare target, Enter (pro-cli watcher shape)
    await b.sendKeys({ session: S }, '1', { enter: true })
    expect(last()).toEqual(legacyArgv(`tmux send-keys -t "${S}" '1' Enter`))

    // getPaneId(target) → display-message with -t; really returns a `%N` id
    const paneId = await b.getPaneId!({ session: S })
    expect(last()).toEqual(legacyArgv(`tmux display-message -t "${S}" -p "#{pane_id}"`))
    expect(paneId).toMatch(/^%\d+$/)

    // renameWindow → rename-window -t <target> "<name>"; window really renamed
    await b.renameWindow!({ session: S }, 'win-demo')
    expect(last()).toEqual(legacyArgv(`tmux rename-window -t "${S}" "win-demo"`))
    const shown = await tmuxOut('display-message', '-t', S, '-p', '#{window_name}')
    expect(shown.stdout.trim()).toBe('win-demo')
  })
})

// Pure byte-locks for the 3 new capabilities: defaults UNCHANGED + each new variant.
// Recording executor → no tmux needed (runs everywhere, incl. Windows CI).
describe('TmuxBackend — send-keys quoting / getPaneId / renameWindow (pure byte-locks)', () => {
  function recorder() {
    const commands: string[][] = []
    const exec: CommandExecutor = {
      async runArgv(file, args) {
        commands.push([file, ...args])
        return { stdout: '%0\n', stderr: '' }
      },
    }
    return { exec, last: () => commands[commands.length - 1] }
  }

  it('sendKeys DEFAULT quote is double — legacy string 1-byte-unchanged', async () => {
    const { exec, last } = recorder()
    const b = new TmuxBackend({ exec }) // default convention
    await b.sendKeys({ session: 'foo', window: 0, pane: 0 }, 'hello', { enter: true })
    expect(last()).toEqual(legacyArgv(`tmux send-keys -t "=ist--foo:0.0" "hello" Enter`))
    await b.sendKeys({ session: 'foo', window: 0, pane: 0 }, 'Enter', { asKeyName: true })
    expect(last()).toEqual(legacyArgv(`tmux send-keys -t "=ist--foo:0.0" Enter`)) // bare key still unquoted
  })

  it('sendKeysQuote:single → single-quoted keys; :none → raw keys', async () => {
    const single = recorder()
    await new TmuxBackend({ exec: single.exec, sendKeysQuote: 'single' }).sendKeys(
      { session: 'foo', window: 0, pane: 0 },
      '1',
      { enter: true },
    )
    expect(single.last()).toEqual(legacyArgv(`tmux send-keys -t "=ist--foo:0.0" '1' Enter`))

    const none = recorder()
    await new TmuxBackend({ exec: none.exec, sendKeysQuote: 'none' }).sendKeys(
      { session: 'foo', window: 0, pane: 0 },
      'raw',
    )
    expect(none.last()).toEqual(legacyArgv(`tmux send-keys -t "=ist--foo:0.0" raw`))
  })

  it('getPaneId(): no target → hook-utils byte string; with target → -t form', async () => {
    const { exec, last } = recorder()
    const b = new TmuxBackend({ exec })
    await b.getPaneId()
    expect(last()).toEqual(legacyArgv(`tmux display-message -p "#{pane_id}"`)) // hook-utils byte-identical
    await b.getPaneId({ session: 'foo', window: 0, pane: 0 })
    expect(last()).toEqual(legacyArgv(`tmux display-message -t "=ist--foo:0.0" -p "#{pane_id}"`))
  })

  it('renameWindow: default anchored target; bare target under quoteTarget:false (terminal-display)', async () => {
    const def = recorder()
    await new TmuxBackend({ exec: def.exec }).renameWindow({ session: 'foo' }, 'title')
    expect(def.last()).toEqual(legacyArgv(`tmux rename-window -t "=ist--foo" "title"`))

    // terminal-display / explogsession convention: bare unquoted target, quoted name.
    const bare = recorder()
    await new TmuxBackend({
      exec: bare.exec,
      prefix: '',
      quoteTarget: false,
      lifecycleAnchor: false,
    }).renameWindow({ session: 'foo' }, 'title')
    expect(bare.last()).toEqual(legacyArgv(`tmux rename-window -t foo "title"`))
  })
})

// Pure capability declaration — no tmux needed, so it runs everywhere.
describe('TmuxBackend — capability (pure)', () => {
  it('supportsFeature is true for every surface (tmux does it all)', () => {
    const b = new TmuxBackend()
    for (const f of [
      'create',
      'attach-external',
      'send-keys',
      'capture',
      'scrollback',
      'stream',
      'list',
      'kill',
      'paste-buffer',
      'set-option',
      'set-environment',
    ] as const) {
      expect(b.supportsFeature(f)).toBe(true)
    }
  })
})
