/**
 * GOLDEN / CHARACTERIZATION TEST — terminal-display tmux command strings (MIGRATED surfaces).
 *
 * Purpose (PLAN-windows-native-conpty.md, T3.4 safety net):
 * Lock the EXACT `tmux ...` byte string that the backend-delegated tmuxSessionExists / setTmuxOption
 * cause to run on Linux, proving byte-identity with the legacy exec strings that the pre-migration
 * characterization (tmux.golden.pre.test.ts, since removed) locked GREEN against un-migrated code.
 *
 * T3.4 ADAPTATION: the executor now delegates to @ist/terminal-backend's TmuxBackend. We inject a
 * real TmuxBackend (terminal-display convention: prefix '' / NO exact-match / UNQUOTED target /
 * 2>/dev/null) wired to a RECORDING executor, and assert the exact command strings — byte-identical
 * to the legacy ones. DO NOT relax a command-string assertion to make a refactor pass.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { TmuxBackend } from '@ist/terminal-backend'
import { argvRecorder, legacyArgv } from './__tests__/legacy-argv'
import { __setBackend } from './backend-bridge'
import { tmuxSessionExists, setTmuxOption } from './executor'

// 0.4.0 seam: runArgv recorder. Assertions keep the LEGACY shell strings verbatim and compare
// against the argv bash parses out of them (legacyArgv) — i.e. byte-identical argv to tmux.
const { calls, exec: recorder } = argvRecorder()

beforeEach(() => {
  calls.length = 0
  // terminal-display convention: bare/unanchored/unquoted target, has-session 2>/dev/null.
  __setBackend(new TmuxBackend({ prefix: '', exactMatch: false, quoteTarget: false, exec: recorder }))
})

afterAll(() => {
  __setBackend(undefined)
})

describe('terminal-display tmux golden commands (backend-delegated)', () => {
  it('tmuxSessionExists -> has-session bare target + 2>/dev/null', async () => {
    await tmuxSessionExists('ist--foo')
    expect(calls).toEqual(['tmux has-session -t ist--foo 2>/dev/null'].map(legacyArgv))
  })

  it('setTmuxOption (status-left-length) -> set-option bare target, quoted value', async () => {
    await setTmuxOption('ist--foo', 'status-left-length', '40')
    expect(calls).toEqual(['tmux set-option -t ist--foo status-left-length "40"'].map(legacyArgv))
  })

  it('setTmuxOption (status-left with #[...] format) -> quoted value verbatim', async () => {
    await setTmuxOption('ist--foo', 'status-left', '#[bg=blue,fg=white,bold] ✽ x #[default] ')
    expect(calls).toEqual([
      'tmux set-option -t ist--foo status-left "#[bg=blue,fg=white,bold] ✽ x #[default] "',
    ].map(legacyArgv))
  })
})
