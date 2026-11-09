/**
 * set/getGlobalOption (sesh-mgr request, terminal-display unblock): server-global tmux options.
 * Golden argv (value = ONE verbatim argv element — `$`/`#`/spaces literal) + a REAL tmux round-trip
 * that is a no-op on the user's server (reads the current value, writes the SAME value back).
 */
import { describe, it, expect } from 'vitest'
import { execSync } from 'child_process'
import { TmuxBackend } from './TmuxBackend.js'
import { ConPtyBackend } from '../conpty/ConPtyBackend.js'
import { TerminalFeatureUnsupportedError } from '../interface.js'
import { defaultExecutor, type CommandExecutor } from '../exec.js'

// Runs only on the per-worker ISOLATED tmux server (src/test-setup/isolate-tmux.testutil.ts) —
// set-option -g is server-wide, so it must never reach the real server.
let hasTmuxServer = false
try {
  execSync('which tmux', { stdio: 'ignore' })
  hasTmuxServer = !process.env.TMUX && !!process.env.TMUX_TMPDIR // isolation guard
} catch {
  hasTmuxServer = false
}

function recorder(stdout = '') {
  const calls: string[][] = []
  const exec: CommandExecutor = {
    async runArgv(f, a) {
      calls.push([f, ...a])
      return { stdout, stderr: '' }
    },
  }
  return { exec, calls }
}

describe('TmuxBackend global options — golden argv', () => {
  it('setGlobalOption: set-option -g <option> <value>, value verbatim', async () => {
    const { exec, calls } = recorder()
    // Options that would alter argv must NOT apply here (value is never quoted/word-split).
    const b = new TmuxBackend({ exec, quoteTarget: false, quoteOptionValue: false, prefix: '' })
    for (const v of ['on', 'off', 'all']) await b.setGlobalOption('allow-passthrough', v)
    for (const v of ['on', 'off']) await b.setGlobalOption('set-titles', v)
    await b.setGlobalOption('set-titles-string', '#S:#W - #{pane_current_command}')
    await b.setGlobalOption('x', '$HOME $(id) "q" a;b')
    expect(calls.map((c) => c.slice(1))).toEqual([
      ['set-option', '-g', 'allow-passthrough', 'on'],
      ['set-option', '-g', 'allow-passthrough', 'off'],
      ['set-option', '-g', 'allow-passthrough', 'all'],
      ['set-option', '-g', 'set-titles', 'on'],
      ['set-option', '-g', 'set-titles', 'off'],
      ['set-option', '-g', 'set-titles-string', '#S:#W - #{pane_current_command}'],
      ['set-option', '-g', 'x', '$HOME $(id) "q" a;b'],
    ])
    expect(calls.every((c) => c[0] === 'tmux')).toBe(true)
  })

  it('getGlobalOption: show-option -g -v <option> → trimmed stdout', async () => {
    const { exec, calls } = recorder('on\n')
    const b = new TmuxBackend({ exec })
    expect(await b.getGlobalOption('allow-passthrough')).toBe('on')
    await b.getGlobalOption('set-titles')
    await b.getGlobalOption('set-titles-string')
    expect(calls.map((c) => c.slice(1))).toEqual([
      ['show-option', '-g', '-v', 'allow-passthrough'],
      ['show-option', '-g', '-v', 'set-titles'],
      ['show-option', '-g', '-v', 'set-titles-string'],
    ])
  })

  it('getGlobalOption rejects when tmux fails', async () => {
    const exec: CommandExecutor = {
      async runArgv() {
        throw new Error('no server running')
      },
    }
    await expect(new TmuxBackend({ exec }).getGlobalOption('set-titles')).rejects.toThrow(/no server/)
  })

  it('feature flag: tmux true, ConPTY false + both methods throw Unsupported', async () => {
    expect(new TmuxBackend().supportsFeature('global-option')).toBe(true)
    const c = new ConPtyBackend({ mode: 'daemon', autoStartDaemon: false })
    expect(c.supportsFeature('global-option')).toBe(false)
    await expect(c.setGlobalOption('set-titles', 'on')).rejects.toBeInstanceOf(TerminalFeatureUnsupportedError)
    await expect(c.getGlobalOption('set-titles')).rejects.toBeInstanceOf(TerminalFeatureUnsupportedError)
  })
})

describe.skipIf(!hasTmuxServer)('TmuxBackend global options — REAL tmux (isolated server)', () => {
  it('set → show round-trip incl. a literal #-format; unknown option rejects', async () => {
    const b = new TmuxBackend({ exec: defaultExecutor, prefix: '' })
    await b.createSession('tbglobal', { command: 'cat' }) // a server for set-option -g to act on
    try {
      await b.setGlobalOption('set-titles', 'on')
      expect(await b.getGlobalOption('set-titles')).toBe('on')
      await b.setGlobalOption('set-titles', 'off')
      expect(await b.getGlobalOption('set-titles')).toBe('off')
      await b.setGlobalOption('set-titles-string', '#S:#W - #{pane_current_command}')
      expect(await b.getGlobalOption('set-titles-string')).toBe('#S:#W - #{pane_current_command}')
      await expect(b.getGlobalOption('no-such-option-xyz')).rejects.toThrow()
    } finally {
      await b.killSession({ session: 'tbglobal' })
    }
  })
})
