/**
 * GOLDEN / CHARACTERIZATION TEST — terminal-display tmux passthrough path (ADDITIVE macOS fix).
 *
 * Purpose: lock the EXACT bytes emitted by the passthrough helpers, byte-identical to the PoC
 * (projects/experimental/tmux-title-poc/src/passthrough.ts):
 *   - setAllowPassthrough -> `tmux set-option -g allow-passthrough <mode>` (via backend.setGlobalOption)
 *   - sendTitleViaDCS     -> ESC P tmux ; ESC ESC ] 0 ; <title> BEL ESC \   (via stdout.write)
 *   - sendTitleViaOSC     -> ESC ] 0 ; <title> BEL                          (via stdout.write)
 * DO NOT relax an assertion — byte-identity with the Mac-validated PoC is the whole point.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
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

import {
  setAllowPassthrough,
  sendTitleViaDCS,
  sendTitleViaOSC,
  getPassthroughConfig,
} from './passthrough'

/** Run `fn` capturing bytes written to stdout; restores write afterwards. */
function captureStdout(fn: () => void): string[] {
  const writes: string[] = []
  const origWrite = process.stdout.write
  ;(process.stdout as unknown as { write: (chunk: unknown) => boolean }).write = (
    chunk: unknown,
  ) => {
    writes.push(String(chunk))
    return true
  }
  try {
    fn()
  } finally {
    process.stdout.write = origWrite
  }
  return writes
}

beforeEach(() => {
  useRecordingBackend()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('terminal-display passthrough golden commands', () => {
  it('setAllowPassthrough({mode:"on"}) -> allow-passthrough on', async () => {
    const ok = await setAllowPassthrough({ mode: 'on' })
    expect(ok).toBe(true)
    expect(calls).toEqual(['tmux set-option -g allow-passthrough on'].map(legacyArgv))
  })

  it('setAllowPassthrough({mode:"all"}) -> allow-passthrough all', async () => {
    const ok = await setAllowPassthrough({ mode: 'all' })
    expect(ok).toBe(true)
    expect(calls).toEqual(['tmux set-option -g allow-passthrough all'].map(legacyArgv))
  })

  it('setAllowPassthrough non-tmux (execSync throws) -> false, no throw', async () => {
    fail = true
    let result: boolean | undefined
    // awaited call: a throw/reject would fail the test (== the original not.toThrow)
    result = await setAllowPassthrough({ mode: 'on' })
    expect(result).toBe(false)
  })

  it('getPassthroughConfig -> show-option -g -v allow-passthrough, trimmed; "" on failure', async () => {
    reply = 'on\n'
    await expect(getPassthroughConfig()).resolves.toBe('on')
    expect(calls).toEqual(['tmux show-option -g -v allow-passthrough'].map(legacyArgv))
    fail = true
    await expect(getPassthroughConfig()).resolves.toBe('')
  })

  it('sendTitleViaDCS -> ESC P tmux ; ESC ESC ] 0 ; title BEL ESC backslash (byte-exact)', () => {
    let ok: boolean | undefined
    const writes = captureStdout(() => {
      ok = sendTitleViaDCS('✽ my-session')
    })
    expect(ok).toBe(true)
    expect(writes).toEqual(['\x1bPtmux;\x1b\x1b]0;✽ my-session\x07\x1b\\'])
  })

  it('sendTitleViaOSC -> ESC ] 0 ; title BEL (byte-exact)', () => {
    let ok: boolean | undefined
    const writes = captureStdout(() => {
      ok = sendTitleViaOSC('✽ my-session')
    })
    expect(ok).toBe(true)
    expect(writes).toEqual(['\x1b]0;✽ my-session\x07'])
  })
})
