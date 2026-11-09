/** v1 stage 3: /tmux extensions — golden argv (pure) + REAL tmux (isolated server). */
import { describe, it, expect, afterAll } from 'vitest'
import { execFileSync, execSync } from 'child_process'
import { TmuxCore } from './TmuxCore.js'
import { createTmuxExtensions } from './extensions.js'
import type { CommandExecutor } from '../../exec.js'
import { CapabilityUnsupportedError, InvalidOptionError, SessionNotFoundError } from '../errors.js'
import type { TerminalBackend } from '../types.js'

let hasTmuxServer = false
try {
  execSync('which tmux', { stdio: 'ignore' })
  hasTmuxServer = !process.env.TMUX && !!process.env.TMUX_TMPDIR
} catch {
  hasTmuxServer = false
}
const PF = '#{pane_id}\t#{pane_pid}\t#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_active}'

function rec(stdout = '') {
  const calls: string[][] = []
  const exec: CommandExecutor = { runArgv: async (_f, a) => (calls.push(a), { stdout, stderr: '' }) }
  return { exec, calls }
}
const reject = (p: Promise<unknown>) => p.then(() => null, (e) => e)

describe('createTmuxExtensions — golden argv', () => {
  it('only on a v1 TmuxCore', () => {
    const fake = { type: 'conpty', version: '0.5.0' } as unknown as TerminalBackend
    expect(() => createTmuxExtensions(fake)).toThrow(CapabilityUnsupportedError)
  })

  it('options / env / window: anchored targets, values as ONE argv element, trailing ";" escaped', async () => {
    const r = rec()
    const x = createTmuxExtensions(new TmuxCore({ exec: r.exec }))
    await x.setOption('w', 'mouse', 'on')
    await x.setGlobalOption('set-titles-string', '#S:#W - #{pane_current_command}')
    await x.setGlobalOption('@v', 'a;')
    await x.setSessionEnvironment('w', { A: '$HOME x', B: 'v;' })
    await x.renameWindow('w', 'title "q"')
    await x.getGlobalOption('allow-passthrough')
    expect(r.calls).toEqual([
      ['set-option', '-t', '=ist--w:', 'mouse', 'on'],
      ['set-option', '-g', 'set-titles-string', '#S:#W - #{pane_current_command}'],
      ['set-option', '-g', '@v', 'a\\;'],
      ['set-environment', '-t', '=ist--w', 'A', '$HOME x'],
      ['set-environment', '-t', '=ist--w', 'B', 'v\\;'],
      ['rename-window', '-t', '=ist--w:', 'title "q"'],
      ['show-option', '-g', '-v', 'allow-passthrough'],
    ])
  })

  it('invalid inputs rejected before running', async () => {
    const r = rec()
    const x = createTmuxExtensions(new TmuxCore({ exec: r.exec }))
    expect(await reject(x.setGlobalOption('bad option', 'x'))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(x.setGlobalOption('@v', 'ends\\;'))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(x.setSessionEnvironment('w', { 'A-B': '1' }))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(x.getSessionOfPane('3'))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(x.listPanes('w', { scope: 'all' } as never))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(x.setOption('w', 'mouse', 'on', { timeoutMs: 0 }))).toBeInstanceOf(InvalidOptionError)
    expect(r.calls).toEqual([])
  })

  it('panes: default scope current-window (G8 legacy), session = -s, none = -a; namespace filter', async () => {
    const r = rec('%1\t10\tist--w\t0\t0\t1\n%2\t11\tother\t0\t0\t1\n')
    const x = createTmuxExtensions(new TmuxCore({ exec: r.exec }))
    const cur = await x.listPanes('w')
    await x.listPanes('w', { scope: 'session' })
    const all = await x.listPanes()
    expect(r.calls).toEqual([
      ['list-panes', '-t', '=ist--w:', '-F', PF],
      ['list-panes', '-s', '-t', '=ist--w', '-F', PF],
      ['list-panes', '-a', '-F', PF],
    ])
    expect(cur).toEqual([{ paneId: '%1', panePid: 10, session: 'w', windowIndex: 0, paneIndex: 0, active: true }])
    expect(all.map((p) => p.session)).toEqual(['w'])
  })
})

describe.skipIf(!hasTmuxServer)('createTmuxExtensions — REAL tmux (isolated server)', () => {
  const core = new TmuxCore()
  const x = createTmuxExtensions(core)
  const made: string[] = []
  afterAll(async () => {
    for (const n of made) await core.killSession(n).catch(() => {})
  })

  it('round-trips options/env/window title, panes by scope, pane → session', async () => {
    made.push('v1ext')
    await core.createSession('v1ext', { argv: ['cat'] })
    await x.setOption('v1ext', '@mine', 'val;')
    expect(execFileSync('tmux', ['show-options', '-t', 'ist--v1ext', '-v', '@mine'], { encoding: 'utf8' }).trim()).toBe('val;')
    await x.setGlobalOption('@tbglobal', '#S x;')
    expect(await x.getGlobalOption('@tbglobal')).toBe('#S x;')
    await x.setSessionEnvironment('v1ext', { TB_E: 'a b;' })
    expect(execFileSync('tmux', ['show-environment', '-t', 'ist--v1ext', 'TB_E'], { encoding: 'utf8' }).trim()).toBe('TB_E=a b;')
    await x.renameWindow('v1ext', 'My Title;')
    expect(execFileSync('tmux', ['display-message', '-p', '-t', '=ist--v1ext:', '#W'], { encoding: 'utf8' }).trim()).toBe('My Title;')

    execFileSync('tmux', ['split-window', '-d', '-t', '=ist--v1ext:', 'cat'])
    execFileSync('tmux', ['new-window', '-d', '-t', '=ist--v1ext:', 'cat'])
    expect(await x.listPanes('v1ext')).toHaveLength(2)
    expect(await x.listPanes('v1ext', { scope: 'session' })).toHaveLength(3)
    const pid = await x.getPaneId('v1ext')
    expect(pid).toMatch(/^%\d+$/)
    expect(await x.getSessionOfPane(pid)).toBe('v1ext')
    expect(await x.getSessionOfPane('%999999')).toBeNull()
    expect(await reject(x.listPanes('v1ext-nope'))).toBeInstanceOf(SessionNotFoundError)
  })
})

describe('createTmuxExtensions — declared features (R-CAP)', () => {
  it('known names pass; unknown names / keys are rejected at construction', () => {
    const core = new TmuxCore({ exec: { runArgv: async () => ({ stdout: '', stderr: '' }) } })
    expect(() => createTmuxExtensions(core, { require: ['globalOption', 'sessionEnvironment'] })).not.toThrow()
    let e: unknown
    try {
      createTmuxExtensions(core, { require: ['globalOption', 'futureThing' as never] })
    } catch (x) {
      e = x
    }
    expect(e).toBeInstanceOf(CapabilityUnsupportedError)
    expect((e as CapabilityUnsupportedError).missing).toEqual(['futureThing'])
    expect(() => createTmuxExtensions(core, { needs: [] } as never)).toThrow(InvalidOptionError)
  })
})
