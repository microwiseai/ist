/**
 * Real tmux, ISOLATED server only: TMUX unset + a fresh TMUX_TMPDIR, so the
 * default socket is a private one. Never touches the user's tmux server.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { checkSessionLiveness } from './liveness'

let hasTmux = true
try {
  execFileSync('tmux', ['-V'])
} catch {
  hasTmux = false
}

describe.skipIf(!hasTmux)('checkSessionLiveness on an isolated tmux server', () => {
  const saved = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR }
  let dir = ''
  const tmux = (...a: string[]) => execFileSync('tmux', a, { env: process.env, stdio: 'pipe' })
  /** Sessions this test creates; afterAll closes each with kill-session (no kill-server) */
  const created = ['liv-a-child', 'liv-a']

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'msg-status-liveness-'))
    delete process.env.TMUX
    process.env.TMUX_TMPDIR = dir
  })
  afterAll(() => {
    // Close only the sessions made here; the isolated server exits by itself
    // once its last session is gone.
    for (const s of created) {
      try {
        tmux('kill-session', '-t', `=${s}`)
      } catch {
        /* already gone */
      }
    }
    if (saved.TMUX !== undefined) process.env.TMUX = saved.TMUX
    if (saved.TMUX_TMPDIR !== undefined) process.env.TMUX_TMPDIR = saved.TMUX_TMPDIR
    else delete process.env.TMUX_TMPDIR
    rmSync(dir, { recursive: true, force: true })
  })

  it('no server running → missing', async () => {
    expect(await checkSessionLiveness('liv-a')).toBe('missing')
  })

  it('live session → exists; prefix sibling does not count; killed → missing', async () => {
    tmux('new-session', '-d', '-s', 'liv-a-child', 'sleep 60')
    expect(await checkSessionLiveness('liv-a')).toBe('missing') // exact match, no prefix match
    tmux('new-session', '-d', '-s', 'liv-a', 'sleep 60')
    expect(await checkSessionLiveness('liv-a')).toBe('exists')
    tmux('kill-session', '-t', '=liv-a')
    expect(await checkSessionLiveness('liv-a')).toBe('missing')
  })
})
