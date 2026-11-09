/**
 * GOLDEN / CHARACTERIZATION TEST — terminal-display tmux set-titles path (ADDITIVE macOS fix).
 *
 * Purpose: lock the EXACT `tmux ...` byte strings emitted by setTitles(), byte-identical to the
 * PoC (projects/experimental/tmux-title-poc/src/set-titles.ts). Since 0.7.0 this path goes through
 * backend.setGlobalOption; the legacy execSync strings are kept verbatim and compared as argv. DO NOT relax an assertion to make a refactor
 * pass — the whole point is byte-identity with the Mac-validated PoC commands.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { vi } from 'vitest'
import { TmuxBackend } from '@ist/terminal-backend'
import { __setBackend } from './backend-bridge'
import { argvRecorder, legacyArgv } from './__tests__/legacy-argv'

// 0.7.0 seam (backend 0.4.0 runArgv): a real TmuxBackend over a recording runArgv executor.
// Assertions keep the LEGACY execSync strings verbatim, compared as the argv bash parsed out of
// them (legacyArgv) — byte-identical argv to tmux. `fail` simulates a non-tmux host.
let fail = false
let reply = ''
const { calls, exec } = argvRecorder(() => {
  if (fail) throw new Error('tmux: command not found')
  return { stdout: reply, stderr: '' }
})

function useRecordingBackend(): void {
  calls.length = 0
  fail = false
  reply = ''
  __setBackend(new TmuxBackend({ prefix: '', exactMatch: false, quoteTarget: false, exec }))
}

afterAll(() => {
  __setBackend(undefined)
})

import { setTitles, getTitlesConfig, WINDOW_FOCUSED_STRING } from './set-titles'

beforeEach(() => {
  useRecordingBackend()
})

describe('terminal-display set-titles golden commands (backend argv-recorded)', () => {
  it('enabled:true + titleString #W -> set-titles on THEN set-titles-string "#W"', async () => {
    const ok = await setTitles({ enabled: true, titleString: WINDOW_FOCUSED_STRING })

    expect(ok).toBe(true)
    expect(calls).toEqual([
      'tmux set-option -g set-titles on',
      'tmux set-option -g set-titles-string "#W"',
    ].map(legacyArgv))
  })

  it('enabled:false -> only set-titles off; NO set-titles-string even if titleString given', async () => {
    const ok = await setTitles({ enabled: false, titleString: WINDOW_FOCUSED_STRING })

    expect(ok).toBe(true)
    expect(calls).toEqual(['tmux set-option -g set-titles off'].map(legacyArgv))
  })

  it('enabled:true with no titleString -> only set-titles on', async () => {
    const ok = await setTitles({ enabled: true })

    expect(ok).toBe(true)
    expect(calls).toEqual(['tmux set-option -g set-titles on'].map(legacyArgv))
  })

  it('non-tmux host (execSync throws) -> returns false, never throws', async () => {
    fail = true

    let result: boolean | undefined
    // awaited call: a throw/reject would fail the test (== the original not.toThrow)
    result = await setTitles({ enabled: true, titleString: WINDOW_FOCUSED_STRING })
    expect(result).toBe(false)
  })

  it('getTitlesConfig -> show-option -g -v set-titles / set-titles-string, trimmed', async () => {
    reply = '#W\n'
    await expect(getTitlesConfig()).resolves.toEqual({ enabled: '#W', titleString: '#W' })
    expect(calls).toEqual([
      'tmux show-option -g -v set-titles',
      'tmux show-option -g -v set-titles-string',
    ].map(legacyArgv))
    fail = true
    await expect(getTitlesConfig()).resolves.toEqual({ enabled: '', titleString: '' })
  })
})
