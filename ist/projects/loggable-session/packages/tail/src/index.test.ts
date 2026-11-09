/**
 * Golden / characterization test — locks the exact tmux ARGV that the backend-delegated tail
 * surface emits on Linux, so the migration to @ist/terminal-backend stays byte-identical
 * (Stream G / tmux-dip campaign, non-destructive).
 *
 * Strategy: construct a TmuxBackend directly with TAIL_TMUX_OPTIONS (or SCREEN_TMUX_OPTIONS) +
 * an injected fake executor that records every argv call (`runArgv`, backend ≥0.4.0). The
 * expected argv is derived from the LEGACY shell command string by a real bash (`legacyArgv`),
 * so the legacy strings below stay the spec: whatever bash would have handed tmux, the backend
 * must hand tmux too. Redirects (`2>/dev/null`) are consumed by bash — never tmux arguments.
 */
import { execFileSync } from 'child_process'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { TmuxBackend } from '@ist/terminal-backend'
import { TAIL_TMUX_OPTIONS, SCREEN_TMUX_OPTIONS, __setScreenBackend, __resetBackend } from './backend.js'
import { captureScreen } from './index.js'

/**
 * Test oracle (same as terminal-backend's legacyArgv.testutil): the argv a REAL bash produced
 * from a legacy shell string. Only for the literal strings in this file.
 */
function legacyArgv(command: string): string[] {
  const out = execFileSync('bash', ['-c', `printf '%s\\0' ${command}`], { encoding: 'utf-8' })
  const parts = out.split('\0')
  parts.pop()
  return parts
}

interface Recorded {
  calls: string[][]
}

/** Fake CommandExecutor: records [file, ...args], returns canned stdout (or rejects). */
function recordingExec(stdout: string, rec: Recorded, fail = false) {
  return {
    runArgv: async (file: string, args: string[]) => {
      rec.calls.push([file, ...args])
      if (fail) throw new Error('tmux: can\'t find session')
      return { stdout, stderr: '' }
    },
  }
}

describe('loggable-tail — byte-identical tmux strings via terminal-backend (Linux)', () => {
  it('has-session is byte-identical to legacy: `tmux has-session -t ist--<name> 2>/dev/null`', async () => {
    const rec: Recorded = { calls: [] }
    const backend = new TmuxBackend({ ...TAIL_TMUX_OPTIONS, exec: recordingExec('', rec) })

    await backend.hasSession({ session: 'demo' })

    expect(rec.calls).toEqual([legacyArgv('tmux has-session -t ist--demo 2>/dev/null')])
  })

  it('capture emits `tmux capture-pane -t ist--<name>: -p -S -<lines>` (legacy + behavior-preserving `:` suffix)', async () => {
    const rec: Recorded = { calls: [] }
    const backend = new TmuxBackend({ ...TAIL_TMUX_OPTIONS, exec: recordingExec('screen', rec) })

    await backend.capture({ session: 'demo' }, { lines: 50 })

    expect(rec.calls).toEqual([legacyArgv('tmux capture-pane -t ist--demo: -p -S -50')])
  })

  it('list-sessions emits `tmux list-sessions -F "#{session_name}"` (legacy, redirect handled in JS)', async () => {
    const rec: Recorded = { calls: [] }
    const backend = new TmuxBackend({ ...TAIL_TMUX_OPTIONS, exec: recordingExec('ist--a\nist--b\nother', rec) })

    const sessions = await backend.listSessions()

    expect(rec.calls).toEqual([legacyArgv('tmux list-sessions -F "#{session_name}"')])
    // and the SessionInfo names carry the raw tmux names (tail strips the prefix downstream)
    expect(sessions.map((s) => s.name)).toEqual(['ist--a', 'ist--b', 'other'])
  })

  it('does not double-prefix an already ist-- prefixed name', async () => {
    const rec: Recorded = { calls: [] }
    const backend = new TmuxBackend({ ...TAIL_TMUX_OPTIONS, exec: recordingExec('', rec) })

    await backend.hasSession({ session: 'ist--demo' })

    expect(rec.calls).toEqual([legacyArgv('tmux has-session -t ist--demo 2>/dev/null')])
  })
})

/**
 * captureScreen golden — the spec is smon-cli src/cli/prompt.ts `captureScreen` (the consumer it
 * replaces): `tmux capture-pane -t ist--<name> -p -S -<lines>`, no has-session, bare target (no
 * `:`), trailing whitespace stripped, '' / error → null.
 */
describe('captureScreen — byte-identical to smon-cli prompt via terminal-backend (Linux)', () => {
  function inject(stdout: string, rec: Recorded, fail = false) {
    __setScreenBackend(new TmuxBackend({ ...SCREEN_TMUX_OPTIONS, exec: recordingExec(stdout, rec, fail) }))
  }

  beforeEach(() => __resetBackend())

  it('emits `tmux capture-pane -t ist--<name> -p -S -50` only (default lines)', async () => {
    const rec: Recorded = { calls: [] }
    inject('some raw screen text\n\n', rec)

    const out = await captureScreen('demo')

    expect(rec.calls).toEqual([legacyArgv('tmux capture-pane -t ist--demo -p -S -50')])
    expect(out).toBe('some raw screen text') // trailing whitespace stripped (smon parity)
  })

  it('honors a custom lines option', async () => {
    const rec: Recorded = { calls: [] }
    inject('x', rec)

    await captureScreen('demo', { lines: 120 })

    expect(rec.calls).toEqual([legacyArgv('tmux capture-pane -t ist--demo -p -S -120')])
  })

  it('returns null when the session does not exist (tmux error)', async () => {
    const rec: Recorded = { calls: [] }
    inject('', rec, true)

    expect(await captureScreen('missing')).toBeNull()
    expect(rec.calls).toHaveLength(1)
  })

  it('returns null for an all-whitespace screen (smon parity)', async () => {
    const rec: Recorded = { calls: [] }
    inject('  \n\n', rec)

    expect(await captureScreen('demo')).toBeNull()
  })
})

/**
 * Error semantics — "오류 동작 동일" gate. Spec = smon-cli src/cli/prompt.ts `captureScreen`:
 *   execSync(`tmux capture-pane -t ist--<name> -p -S -<lines>`, { timeout: 5000 }) inside
 *   `try { … } catch { return null }` → EVERY failure (session missing, no tmux server, tmux
 *   command failure, tmux binary missing, 5s timeout, shell-hostile name) yields `null`, never a
 *   throw; an empty / all-whitespace screen also yields `null`.
 */
describe('captureScreen — error semantics identical to smon-cli prompt (null, never throws)', () => {
  type Behavior = (args: string[], opts?: { timeoutMs?: number }) => Promise<{ stdout: string; stderr: string }>
  function execErr(message: string, stderr: string, code: number | string = 1): Error {
    return Object.assign(new Error(message), { stderr, code })
  }
  function injectBehavior(behavior: Behavior, rec: { calls: string[][]; opts: unknown[] }) {
    __setScreenBackend(
      new TmuxBackend({
        ...SCREEN_TMUX_OPTIONS,
        exec: {
          runArgv: async (file: string, args: string[], opts?: { timeoutMs?: number }) => {
            rec.calls.push([file, ...args])
            rec.opts.push(opts)
            return behavior(args, opts)
          },
        },
      }),
    )
  }

  beforeEach(() => __resetBackend())

  const failures: Array<[string, Behavior]> = [
    ['session does not exist', async () => { throw execErr('Command failed', "can't find session: ist--missing\n") }],
    ['tmux server not running', async () => { throw execErr('Command failed', 'no server running on /tmp/tmux-1000/default\n') }],
    ['tmux command fails (other error)', async () => { throw execErr('Command failed', 'unknown option -- z\n') }],
    ['tmux binary missing (ENOENT)', async () => { throw execErr('spawn tmux ENOENT', '', 'ENOENT') }],
    ['executor reports a kill-on-timeout', async () => { throw Object.assign(execErr('timed out', '', 'ETIMEDOUT'), { timedOut: true }) }],
  ]
  for (const [label, behavior] of failures) {
    it(`${label} → null (no throw)`, async () => {
      const rec = { calls: [] as string[][], opts: [] as unknown[] }
      injectBehavior(behavior, rec)
      await expect(captureScreen('missing')).resolves.toBeNull()
      expect(rec.calls).toEqual([legacyArgv('tmux capture-pane -t ist--missing -p -S -50')])
    })
  }

  it('passes the legacy 5000ms timeout to the executor (smon execSync timeout: 5000)', async () => {
    const rec = { calls: [] as string[][], opts: [] as unknown[] }
    injectBehavior(async () => ({ stdout: 'screen', stderr: '' }), rec)
    await captureScreen('demo')
    expect(rec.opts).toEqual([expect.objectContaining({ timeoutMs: 5000 })])
  })

  it('a hung tmux call resolves to null at the 5s deadline (not a hang, not a throw)', async () => {
    vi.useFakeTimers()
    try {
      const rec = { calls: [] as string[][], opts: [] as unknown[] }
      injectBehavior(() => new Promise(() => {}), rec) // executor ignores the timeout entirely
      let settled: { v: string | null } | { e: unknown } | undefined
      captureScreen('demo').then((v) => { settled = { v } }, (e) => { settled = { e } })
      await vi.advanceTimersByTimeAsync(4999)
      expect(settled).toBeUndefined()
      await vi.advanceTimersByTimeAsync(5300 - 4999)
      expect(settled).toEqual({ v: null })
    } finally {
      vi.useRealTimers()
    }
  })

  it('a shell-hostile session name → null, tmux never invoked (smon: catch → null)', async () => {
    const rec = { calls: [] as string[][], opts: [] as unknown[] }
    injectBehavior(async () => ({ stdout: 'should not run', stderr: '' }), rec)
    await expect(captureScreen('x; rm -rf ~')).resolves.toBeNull()
    await expect(captureScreen('$(id)')).resolves.toBeNull()
    expect(rec.calls).toEqual([])
  })

  it('empty stdout → null', async () => {
    const rec = { calls: [] as string[][], opts: [] as unknown[] }
    injectBehavior(async () => ({ stdout: '', stderr: '' }), rec)
    await expect(captureScreen('demo')).resolves.toBeNull()
  })
})
