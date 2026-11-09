/**
 * Trailing ';' matrix (task 13 stage 5a, decided with win-dev): every v1 path that takes free-form
 * text keeps a trailing ';' run. tmux eats an argv element's trailing ';' as a command separator,
 * so each path either escapes it (`\;`), sends it as bytes (`-H 3b`), quotes it inside the pane
 * command, or rejects it by grammar (names). 0.4 is NOT changed (decision: fixed in v1 only).
 *
 * Paths: typeText (0.4 default sendKeys text), pressKeys (key names), setSessionEnvironment,
 * setOption / setGlobalOption values, renameWindow, createSession (argv / env / cwd),
 * renameSession / session names. Golden argv + REAL isolated tmux.
 */
import { describe, it, expect, afterAll } from 'vitest'
import { execFileSync, execSync } from 'child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { TmuxCore } from './TmuxCore.js'
import { createTmuxExtensions } from './extensions.js'
import type { CommandExecutor } from '../../exec.js'
import { InvalidNameError, InvalidOptionError } from '../errors.js'

const INFO_LINE = 'ist--s\t1\t9\t/x\tsh\t80\t24\t1\n'

function rec() {
  const calls: string[][] = []
  const exec: CommandExecutor = {
    async runArgv(_f, a) {
      calls.push(a)
      return { stdout: a[0] === 'new-session' ? INFO_LINE : '', stderr: '' }
    },
  }
  return { exec, calls }
}
const reject = (p: Promise<unknown>) => p.then(() => undefined, (e) => e)

describe('trailing ";" — golden argv (v1)', () => {
  it('typeText: body literal, the ";" run as hex bytes', async () => {
    const r = rec()
    await new TmuxCore({ exec: r.exec }).typeText('s', 'echo a;;')
    expect(r.calls).toEqual([
      ['send-keys', '-t', '=ist--s:', '-l', '--', 'echo a'],
      ['send-keys', '-t', '=ist--s:', '-H', '3b', '3b'],
    ])
  })

  it('pressKeys: ";" and "M-;" escaped', async () => {
    const r = rec()
    await new TmuxCore({ exec: r.exec }).pressKeys('s', [';', 'M-;'])
    expect(r.calls).toEqual([['send-keys', '-t', '=ist--s:', '--', '\\;', 'M-\\;']])
  })

  it('createSession: env value and cwd escaped; argv quoted inside the pane command', async () => {
    const r = rec()
    await new TmuxCore({ exec: r.exec }).createSession('s', { argv: ['sh', '-c', 'x', 'last;'], env: { A: 'v;', B: 'w;;' }, cwd: '/d;' })
    const a = r.calls[0]
    expect(a.slice(a.indexOf('-c'), a.indexOf('-c') + 2)).toEqual(['-c', '/d\\;'])
    expect(a.filter((_, i) => a[i - 1] === '-e')).toEqual(['A=v\\;', 'B=w;\\;'])
    expect(a.at(-1)).toBe(`'sh' '-c' 'x' 'last;'`)
    expect(a.filter((x) => x.endsWith(';') && !x.endsWith('\\;'))).toEqual([]) // nothing tmux would eat
  })

  it('createSession: an env value / cwd ending in "\\;" is ambiguous → InvalidOption, nothing runs', async () => {
    const r = rec()
    const b = new TmuxCore({ exec: r.exec })
    expect(await reject(b.createSession('s', { argv: ['sh'], env: { A: 'v\\;' } }))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(b.createSession('s', { argv: ['sh'], cwd: '/d\\;' }))).toBeInstanceOf(InvalidOptionError)
    expect(r.calls).toEqual([])
  })

  it('extensions: env / option / global option / window title values escaped', async () => {
    const r = rec()
    const x = createTmuxExtensions(new TmuxCore({ exec: r.exec }))
    await x.setSessionEnvironment('s', { E: 'e;' })
    await x.setOption('s', '@o', 'o;')
    await x.setGlobalOption('@g', 'g;;')
    await x.renameWindow('s', 't;')
    expect(r.calls).toEqual([
      ['set-environment', '-t', '=ist--s', 'E', 'e\\;'],
      ['set-option', '-t', '=ist--s:', '@o', 'o\\;'],
      ['set-option', '-g', '@g', 'g;\\;'],
      ['rename-window', '-t', '=ist--s:', 't\\;'],
    ])
  })

  it('session names: ";" is outside the grammar (create / rename / any op) → InvalidName', async () => {
    const r = rec()
    const b = new TmuxCore({ exec: r.exec })
    expect(await reject(b.createSession('s;', { argv: ['sh'] }))).toBeInstanceOf(InvalidNameError)
    expect(await reject(b.renameSession('s', 'n;'))).toBeInstanceOf(InvalidNameError)
    expect(await reject(b.renameSession('s;', 'n'))).toBeInstanceOf(InvalidNameError)
    expect(r.calls).toEqual([])
  })
})

let hasTmuxServer = false
try {
  execSync('which tmux', { stdio: 'ignore' })
  hasTmuxServer = !process.env.TMUX && !!process.env.TMUX_TMPDIR
} catch {
  hasTmuxServer = false
}

async function waitFor(f: () => Promise<boolean> | boolean, ms = 15000): Promise<boolean> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (await f()) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return false
}

describe.skipIf(!hasTmuxServer)('trailing ";" — REAL tmux (isolated server)', () => {
  const b = new TmuxCore()
  const x = createTmuxExtensions(b)
  const dir = mkdtempSync(join(tmpdir(), 'ist-v1-semi-'))
  const made: string[] = []
  afterAll(async () => {
    for (const s of made) await b.killSession(s).catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  })

  it('createSession keeps ";" in argv, env and cwd', async () => {
    const cwd = join(dir, 'd;')
    mkdirSync(cwd)
    made.push('semi1')
    const script = 'printf "ARG=%s ENV=%s PWD=%s\\n" "$1" "$TB_SEMI" "$PWD"; exec sleep 60'
    const d = await b.createSession('semi1', { argv: ['sh', '-c', script, 'sh', 'last;'], env: { TB_SEMI: 'v;;' }, cwd })
    expect(d.cwd).toBe(cwd)
    const ok = await waitFor(async () => (await b.capture('semi1')).text.includes(`ARG=last; ENV=v;; PWD=${cwd}`))
    expect(ok, (await b.capture('semi1')).text).toBe(true)
    expect(execFileSync('tmux', ['show-environment', '-t', '=ist--semi1', 'TB_SEMI'], { encoding: 'utf8' }).trim()).toBe('TB_SEMI=v;;')
  })

  it('typeText / pressKeys / extension values keep ";"', async () => {
    made.push('semi2')
    await b.createSession('semi2', { argv: ['bash', '--norc', '--noprofile', '-c', 'stty -echo; cat'] })
    await waitFor(async () => (await b.getSessionInfo('semi2'))?.currentCommand === 'cat', 5000)
    await b.typeText('semi2', 'typed;;')
    await b.pressKeys('semi2', ['Enter', 'k', ';', 'Enter'])
    expect(await waitFor(async () => {
      const lines = (await b.capture('semi2')).text.split('\n')
      return lines.includes('typed;;') && lines.includes('k;')
    })).toBe(true)

    await x.setSessionEnvironment('semi2', { TB_E: 'e;' })
    expect(execFileSync('tmux', ['show-environment', '-t', '=ist--semi2', 'TB_E'], { encoding: 'utf8' }).trim()).toBe('TB_E=e;')
    await x.setOption('semi2', '@semi', 'o;;')
    expect(execFileSync('tmux', ['show-options', '-t', 'ist--semi2', '-v', '@semi'], { encoding: 'utf8' }).trim()).toBe('o;;')
    await x.setGlobalOption('@tbsemi', 'g;')
    expect(await x.getGlobalOption('@tbsemi')).toBe('g;')
    await x.renameWindow('semi2', 'W;;')
    expect(execFileSync('tmux', ['display-message', '-p', '-t', '=ist--semi2:', '#W'], { encoding: 'utf8' }).trim()).toBe('W;;')
  })
})
