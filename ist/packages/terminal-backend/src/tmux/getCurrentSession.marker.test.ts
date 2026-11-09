/**
 * Stream H (owner ruling #1) — TmuxBackend.getCurrentSession is MARKER-FIRST.
 *
 * IST_SESSION_NAME (the unified SSOT marker) wins when set; otherwise the legacy
 * `tmux display-message -p "#S"` fallback runs BYTE-IDENTICALLY (golden-locked here). Off-tmux
 * (no $TMUX, e.g. all of win32) it returns null without shelling out. No OS branch.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TmuxBackend } from './TmuxBackend.js'
import type { CommandExecutor, ExecResult } from '../exec.js'

function fakeExec(stdout: string) {
  const calls: string[][] = []
  const exec: CommandExecutor = {
    async runArgv(file: string, args: string[]): Promise<ExecResult> {
      calls.push([file, ...args])
      return { stdout, stderr: '' }
    },
  }
  return { exec, calls }
}

describe('TmuxBackend.getCurrentSession — marker-first', () => {
  let prevMarker: string | undefined
  let prevTmux: string | undefined
  beforeEach(() => {
    prevMarker = process.env.IST_SESSION_NAME
    prevTmux = process.env.TMUX
  })
  afterEach(() => {
    if (prevMarker === undefined) delete process.env.IST_SESSION_NAME
    else process.env.IST_SESSION_NAME = prevMarker
    if (prevTmux === undefined) delete process.env.TMUX
    else process.env.TMUX = prevTmux
  })

  it('marker set → returns it and does NOT shell out to tmux', async () => {
    process.env.IST_SESSION_NAME = 'ist--foo'
    const { exec, calls } = fakeExec('SHOULD_NOT_BE_USED')
    const b = new TmuxBackend({ exec })
    expect(await b.getCurrentSession()).toBe('ist--foo')
    expect(calls).toHaveLength(0)
  })

  it('marker absent + in tmux → byte-identical `tmux display-message -p "#S"` fallback', async () => {
    delete process.env.IST_SESSION_NAME
    process.env.TMUX = '/tmp/tmux-1000/default,1,0'
    const { exec, calls } = fakeExec('ist--legacy\n')
    const b = new TmuxBackend({ exec })
    expect(await b.getCurrentSession()).toBe('ist--legacy')
    // legacy string `tmux display-message -p "#S"` → argv (no shell)
    expect(calls).toEqual([['tmux', 'display-message', '-p', '#S']])
  })

  it('marker absent + not in tmux → null, no shell-out (win32-safe path)', async () => {
    delete process.env.IST_SESSION_NAME
    delete process.env.TMUX
    const { exec, calls } = fakeExec('x')
    const b = new TmuxBackend({ exec })
    expect(await b.getCurrentSession()).toBeNull()
    expect(calls).toHaveLength(0)
  })
})
