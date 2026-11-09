/**
 * GOLDEN / CHARACTERIZATION TEST — terminal-display setTmuxWindowName (rename-window).
 *
 * Purpose (PLAN-windows-native-conpty.md, T3.4): lock the EXACT `tmux rename-window ...` byte
 * string. Previously DEFERRED (the backend had no rename-window); now completed against the
 * extended backend. The string is byte-identical to the legacy execTmux command that the earlier
 * characterization (tmux.deferred.golden.test.ts, since removed) locked GREEN.
 *
 * A real TmuxBackend (terminal-display convention: prefix '' / no exact-match / UNQUOTED bare
 * target) is injected over a RECORDING executor. The window name is pre-escaped by the wrapper and
 * emitted double-quoted verbatim. DO NOT relax the assertion.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { TmuxBackend } from '@ist/terminal-backend'
import { argvRecorder, legacyArgv } from './__tests__/legacy-argv'
import { __setBackend } from './backend-bridge'
import { setTmuxWindowName } from './window'

// 0.4.0 seam: runArgv recorder. Assertions keep the LEGACY shell strings verbatim and compare
// against the argv bash parses out of them (legacyArgv) — i.e. byte-identical argv to tmux.
const { calls, exec: recorder } = argvRecorder()

beforeEach(() => {
  calls.length = 0
  __setBackend(new TmuxBackend({ prefix: '', exactMatch: false, quoteTarget: false, exec: recorder }))
})

afterAll(() => {
  __setBackend(undefined)
})

describe('terminal-display rename-window golden (backend-delegated)', () => {
  it('setTmuxWindowName -> rename-window bare target, then pin name via automatic-rename off (default claude icon ✽)', async () => {
    await setTmuxWindowName('ist--foo', 'x', 'claude')
    // rename-window sets #W='✽ x'; the follow-up set-option automatic-rename off keeps tmux from
    // reverting #W to the foreground process name (the macOS 'node' tab bug fix).
    expect(calls).toEqual([
      'tmux rename-window -t ist--foo "✽ x"',
      'tmux set-option -t ist--foo automatic-rename "off"',
    ].map(legacyArgv))
  })

  it('setTmuxWindowName escapes embedded double quotes in the name verbatim', async () => {
    await setTmuxWindowName('ist--foo', 'a"b', 'claude')
    expect(calls).toEqual([
      'tmux rename-window -t ist--foo "✽ a\\"b"',
      'tmux set-option -t ist--foo automatic-rename "off"',
    ].map(legacyArgv))
  })
})
