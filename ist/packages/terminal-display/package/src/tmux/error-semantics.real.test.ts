/**
 * ERROR-SEMANTICS CHARACTERIZATION (tmux-dip regression gate 5) — REAL tmux, isolated server.
 *
 * Locks what every tmux-touching public call returns when things go wrong, so the backend
 * migration cannot silently flip reject ↔ false/'' (fail-open/fail-closed). Written and run GREEN
 * against the PRE-migration code (v0.6.0: shell exec / execSync) first, then against the migrated
 * code. Every call is `await`ed so the same assertions hold for the legacy sync API and the 0.7.0
 * async API.
 *
 * ISOLATION (tmux-dip README "real-tmux 시험 주의") — this file runs `set-option -g`, which on the
 * real server would apply to EVERY session. Hence:
 *   - TMUX is removed from this process env BEFORE any tmux call (with TMUX set, tmux ignores
 *     TMUX_TMPDIR and talks to the real server);
 *   - each scenario gets its own EXISTING mkdtemp dir as TMUX_TMPDIR (a missing dir falls back to
 *     the default socket = real server);
 *   - before any mutation, the new server's #{socket_path} is asserted to live under that dir
 *     (fail closed otherwise);
 *   - cleanup is backend.killSession() for the sessions this file created (never kill-server);
 *   - the negative "tmux missing" case uses a minimal PATH (no shims).
 *
 * Backend: the bridge's native import() is unavailable under vitest, so the SAME production backend
 * (TmuxBackend, bridge convention prefix '' / no `=` / unquoted, DEFAULT real executor) is injected
 * through the seam. Without this, failures would be vacuous (import error, not tmux error).
 *
 * Timeout: neither the legacy path (execSync / exec, no timeout) nor the backend path (execFile,
 * no timeoutMs) sets a timeout — equal by construction, not exercised here.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { basename, dirname, join, resolve } from 'path'
import { tmpdir } from 'os'
import { TmuxBackend } from '@ist/terminal-backend'
import { __setBackend } from './backend-bridge'
import * as td from '../index'

const saved = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR, PATH: process.env.PATH }
// Drop TMUX at module load — before ANY tmux invocation, including the availability probe.
delete process.env.TMUX

let hasTmux = true
try {
  execFileSync('tmux', ['-V'], { stdio: 'ignore' })
} catch {
  hasTmux = false
}

const S = 'ist--tderr'
const backend = new TmuxBackend({ prefix: '', exactMatch: false, quoteTarget: false })
const dirs: string[] = []
/** sessions this file created, with the isolated dir their server lives in */
const created: { dir: string; session: string }[] = []

const TMP_PREFIX = 'tde.'

function freshTmpdir(): string {
  // short path: tmux socket paths are limited to ~100 bytes
  const d = mkdtempSync(join(tmpdir(), TMP_PREFIX))
  dirs.push(d)
  return d
}

/**
 * Delete ONLY a dir this file created via mkdtempSync(join(tmpdir(), TMP_PREFIX)): it must be a
 * direct child of os.tmpdir() named TMP_PREFIX + suffix. Anything else throws, nothing is deleted
 * (same rule as loggable-session test-support rmOwnTempDir).
 */
function rmOwnTempDir(dir: string): void {
  const resolved = resolve(dir)
  const name = basename(resolved)
  const okParent = dirname(resolved) === resolve(tmpdir())
  const okName = name.startsWith(TMP_PREFIX) && name.length > TMP_PREFIX.length
  if (!okParent || !okName) {
    throw new Error(`rmOwnTempDir: refusing to delete '${dir}' (not an mkdtemp '${TMP_PREFIX}' dir under ${tmpdir()})`)
  }
  rmSync(resolved, { recursive: true, force: true })
}

/**
 * Start a session on a fresh ISOLATED server and prove it is isolated before any test mutates
 * global options: TMUX must be unset and the server socket must live under the mkdtemp dir.
 */
function startIsolated(session: string): void {
  if (process.env.TMUX) throw new Error('isolation: TMUX is set — refusing to touch tmux')
  const dir = freshTmpdir()
  if (!existsSync(dir)) throw new Error(`isolation: TMUX_TMPDIR ${dir} does not exist`)
  process.env.TMUX_TMPDIR = dir
  execFileSync('tmux', ['new-session', '-d', '-s', session, 'cat'], { stdio: 'ignore' })
  created.push({ dir, session })
  const sock = execFileSync('tmux', ['display-message', '-p', '-t', session, '#{socket_path}'], {
    encoding: 'utf-8',
  }).trim()
  if (!sock.startsWith(dir + '/')) {
    throw new Error(`isolation: server socket ${sock} is not under ${dir} — aborting`)
  }
}

beforeAll(() => {
  __setBackend(backend)
})

afterAll(async () => {
  __setBackend(undefined)
  process.env.PATH = saved.PATH
  for (const { dir, session } of created) {
    process.env.TMUX_TMPDIR = dir
    try { await backend.killSession({ session }) } catch { /* already gone */ }
  }
  for (const d of dirs) rmOwnTempDir(d)
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

beforeEach(() => {
  process.env.PATH = saved.PATH
})

describe.skipIf(!hasTmux)('error semantics — server up, session missing', () => {
  beforeAll(() => {
    startIsolated('ist--other')
  })

  it('tmuxSessionExists → false', async () => {
    expect(await td.tmuxSessionExists(S)).toBe(false)
  })
  it('setTmuxOption → rejects; throwOnError:false → resolves', async () => {
    await expect(td.setTmuxOption(S, 'status-left', 'x')).rejects.toBeTruthy()
    await expect(td.setTmuxOption(S, 'status-left', 'x', { throwOnError: false })).resolves.toBeUndefined()
  })
  it('setTmuxWindowName → rejects', async () => {
    await expect(td.setTmuxWindowName(S, 'x')).rejects.toBeTruthy()
  })
  it('applyTmuxStatusBar → rejects', async () => {
    await expect(td.applyTmuxStatusBar(S, 'x')).rejects.toBeTruthy()
  })
  it('applySessionDisplay → statusBar/windowName false, setTitles true (global ok)', async () => {
    const r = await td.applySessionDisplay({ sessionName: 'x', tmuxSession: S })
    expect([r.tmuxStatusBar, r.tmuxWindowName, r.tmuxSetTitles]).toEqual([false, false, true])
  })
  it('global set/get succeed (server up)', async () => {
    expect(await td.setTitles({ enabled: true, titleString: '#W' })).toBe(true)
    expect(await td.getTitlesConfig()).toEqual({ enabled: 'on', titleString: '#W' })
    expect(await td.setAllowPassthrough({ mode: 'on' })).toBe(true)
    expect(await td.getPassthroughConfig()).toBe('on')
  })
})

describe.skipIf(!hasTmux)('error semantics — command fails (server up, session exists)', () => {
  beforeAll(() => {
    startIsolated(S)
  })

  it('setTmuxOption unknown option → rejects; throwOnError:false → resolves', async () => {
    await expect(td.setTmuxOption(S, 'no-such-option-x', 'v')).rejects.toBeTruthy()
    await expect(td.setTmuxOption(S, 'no-such-option-x', 'v', { throwOnError: false })).resolves.toBeUndefined()
  })
  it('tmuxSessionExists (exists) → true', async () => {
    expect(await td.tmuxSessionExists(S)).toBe(true)
  })
})

function noServerOrNoTmux(label: string, setup: () => void): void {
  describe.skipIf(!hasTmux)(`error semantics — ${label}`, () => {
    beforeEach(setup)

    it('tmuxSessionExists → false', async () => {
      expect(await td.tmuxSessionExists(S)).toBe(false)
    })
    it('setTmuxOption → rejects; throwOnError:false → resolves', async () => {
      await expect(td.setTmuxOption(S, 'status-left', 'x')).rejects.toBeTruthy()
      await expect(td.setTmuxOption(S, 'status-left', 'x', { throwOnError: false })).resolves.toBeUndefined()
    })
    it('setTmuxWindowName → rejects', async () => {
      await expect(td.setTmuxWindowName(S, 'x')).rejects.toBeTruthy()
    })
    it('setTitles → false; setAllowPassthrough → false (never throw)', async () => {
      expect(await td.setTitles({ enabled: true, titleString: '#W' })).toBe(false)
      expect(await td.setAllowPassthrough({ mode: 'on' })).toBe(false)
    })
    it("getTitlesConfig → {'',''}; getPassthroughConfig → ''", async () => {
      expect(await td.getTitlesConfig()).toEqual({ enabled: '', titleString: '' })
      expect(await td.getPassthroughConfig()).toBe('')
    })
    it('applySessionDisplay → all tmux results false, no throw', async () => {
      const r = await td.applySessionDisplay({ sessionName: 'x', tmuxSession: S })
      expect([r.tmuxStatusBar, r.tmuxWindowName, r.tmuxSetTitles]).toEqual([false, false, false])
    })
  })
}

let noServerDir: string | undefined
noServerOrNoTmux('no tmux server', () => {
  noServerDir ??= freshTmpdir()
  process.env.TMUX_TMPDIR = noServerDir
})

let noTmuxDir: string | undefined
noServerOrNoTmux('tmux binary missing (minimal PATH, no shims)', () => {
  noTmuxDir ??= freshTmpdir() // belt and braces: even if a tmux were found, no server lives here
  process.env.TMUX_TMPDIR = noTmuxDir
  process.env.PATH = '/nonexistent-tde'
})
