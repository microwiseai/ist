/**
 * 0.5.3: TmuxBackend.createSession honours cols/rows (`new-session -x/-y`), so loggable-core C4
 * (create at the caller's terminal size) has an effect on Linux too. Real tmux; skips without it.
 */
import { describe, it, expect, afterAll } from 'vitest'
import { execSync } from 'child_process'
import { TmuxBackend } from './TmuxBackend.js'
import { defaultExecutor, type CommandExecutor } from '../exec.js'

let hasTmux = false
try {
  execSync('which tmux', { stdio: 'ignore' })
  hasTmux = true
} catch {
  hasTmux = false
}

function spy() {
  const commands: string[][] = []
  const exec: CommandExecutor = {
    async runArgv(file, args, options) {
      commands.push([file, ...args])
      return defaultExecutor.runArgv(file, args, options)
    },
  }
  return { exec, last: () => commands[commands.length - 1] }
}

const names: string[] = []
afterAll(() => {
  for (const n of names) {
    try {
      execSync(`tmux kill-session -t "=${n}" 2>/dev/null`, { stdio: 'ignore' })
    } catch {
      /* gone */
    }
  }
})

describe.skipIf(!hasTmux)('TmuxBackend createSession cols/rows', () => {
  it('passes -x/-y and the pane really has that size', async () => {
    const { exec, last } = spy()
    const b = new TmuxBackend({ exec })
    const S = `tbsize-${process.pid}`
    names.push(`ist--${S}`)
    await b.createSession(S, { command: 'cat', cols: 97, rows: 31 })
    expect(last()).toEqual(['tmux', 'new-session', '-d', '-s', `ist--${S}`, '-x', '97', '-y', '31', 'cat'])
    expect(await b.getPaneSize({ session: S, window: 0, pane: 0 })).toEqual({ width: 97, height: 31 })
    await b.killSession({ session: S })
  })

  it('no cols/rows → argv unchanged; unusable values are ignored (no new throw)', async () => {
    const { exec, last } = spy()
    const b = new TmuxBackend({ exec })
    const S = `tbsize0-${process.pid}`
    names.push(`ist--${S}`)
    await b.createSession(S, { command: 'cat' })
    expect(last()).toEqual(['tmux', 'new-session', '-d', '-s', `ist--${S}`, 'cat'])
    await b.killSession({ session: S })
    await b.createSession(S, { command: 'cat', cols: 0, rows: Number.NaN })
    expect(last()).toEqual(['tmux', 'new-session', '-d', '-s', `ist--${S}`, 'cat'])
    await b.killSession({ session: S })
  })
})
