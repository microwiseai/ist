/**
 * LoggableSession / utils — REAL tmux verification with a PASS-THROUGH SPY (실물 우선, w2 pattern).
 *
 * Single source of truth for the cleanly convertible lifecycle surface. A pass-through
 * child_process mock records every `tmux ...` string AND runs it for real (no fake executor),
 * so each assertion proves BOTH byte-identity and real behavior at once:
 *   - utils.tmuxSessionExists → real `tmux has-session -t =<name> 2>/dev/null`
 *   - LoggableSession.stop()   → real `tmux kill-session -t <name>` that actually kills it
 *
 * This REPLACES the deleted mock command-lock utils.tmux.golden.test.ts and the stop() half of
 * LoggableSession.lifecycle.golden.test.ts.
 *
 * SCOPE: start() and the pipe-pane / optimized processors are NOT here — they need a real CLI
 * adapter binary + detached streamer and cannot run hermetically, so they stay as REQUIRED
 * command-string locks (LoggableSession.lifecycle.golden / *Processor.golden), documented there.
 *
 * Skips automatically when tmux is absent. Uses a real FileSystemRegistry in a unique temp dir
 * + pid-unique sessions; self-cleaning.
 *
 * Run: npx vitest run src/LoggableSession.real-tmux.test.ts
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'

// Pass-through spy at the child_process boundary: record the argv, then run it for real.
// tmux-dip executor change (run → runArgv): terminal-backend 0.4 runs tmux via execFile (argv).
// Recorded argv are JSON-encoded; expectations keep the LEGACY command strings verbatim and
// convert them with a real bash (legacyArgv) → byte-identity of what tmux receives.
const rec = vi.hoisted(() => ({ commands: [] as string[] }))
vi.mock('child_process', async (importOriginal) => {
  const actual: any = await importOriginal()
  const { promisify } = await import('util')
  const custom = Symbol.for('nodejs.util.promisify.custom')
  const execFile: any = (file: string, args: string[], ...rest: any[]) => {
    rec.commands.push(JSON.stringify([file, ...args]))
    return actual.execFile(file, args, ...rest)
  }
  execFile[custom] = (file: string, args: string[], opts?: any) => {
    rec.commands.push(JSON.stringify([file, ...args]))
    return promisify(actual.execFile)(file, args, opts)
  }
  return { ...actual, execFile }
})

import { execSync, execFileSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { tmuxSessionExists } from './utils'
import { LoggableSession } from './LoggableSession'
import { FileSystemRegistry } from './registry/FileSystemRegistry'
import type { ActiveSession } from './types'
import { legacyArgv } from './test-support/legacy-argv'
import { isolateTmux, killTestSession, rmOwnTempDir } from './test-support/test-cleanup'

// Real-tmux tests run on an ISOLATED server only (README "real-tmux 시험 주의").
const iso = isolateTmux()
afterAll(() => iso.teardown())

/** Legacy command string → the JSON-encoded argv the shell delivered (spy format). */
const L = (cmd: string) => JSON.stringify(legacyArgv(execFileSync, cmd))

let hasTmux = false
try {
  execSync('which tmux', { stdio: 'ignore' })
  hasTmux = true
} catch {
  hasTmux = false
}

// Session cleanup through the backend (README: no direct `tmux kill-session`).
const rawKill = (name: string) => killTestSession(name)

beforeEach(() => {
  rec.commands.length = 0
})

describe.skipIf(!hasTmux)('utils.tmuxSessionExists — real tmux + byte-identity spy', () => {
  const name = `lgreal-exists-${process.pid}`
  afterAll(() => rawKill(name))

  it('false→true→false across a real session, emitting the exact has-session command', async () => {
    expect(await tmuxSessionExists(name)).toBe(false)
    // verbatim legacy string: bash treats `2>/dev/null` as a redirect, not a tmux argument.
    expect(rec.commands).toContain(L(`tmux has-session -t =${name} 2>/dev/null`))

    execSync(`tmux new-session -d -s "${name}" bash`)
    expect(await tmuxSessionExists(name)).toBe(true)

    await rawKill(name)
    expect(await tmuxSessionExists(name)).toBe(false)
  }, 30_000) // real tmux: the 5s default flakes under load
})

describe.skipIf(!hasTmux)('LoggableSession.stop() — real kill-session + byte-identity spy', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ist-lgreal-'))
  const registry = new FileSystemRegistry({ basePath: base, prefix: 'istreal' })
  const sessionName = `stop-${process.pid}`
  const tmuxName = `istreal-${sessionName}` // LoggableSession: `${prefix}-${name}`

  afterAll(async () => {
    await rawKill(tmuxName)
    rmOwnTempDir(base, 'ist-lgreal-')
  })

  it('kills the real tmux session in the registry and emits the exact kill-session command', async () => {
    registry.initAppDir()
    execSync(`tmux new-session -d -s "${tmuxName}" bash`)
    expect(await tmuxSessionExists(tmuxName)).toBe(true)

    const logDir = path.join(registry.getLogsDir(), sessionName)
    fs.mkdirSync(logDir, { recursive: true })
    registry.saveActiveSession(sessionName, {
      tmux_session: tmuxName,
      log_dir: logDir,
      started_at: new Date().toISOString(),
    } as ActiveSession)

    rec.commands.length = 0
    await new LoggableSession(sessionName, registry).stop()

    // byte-identity: the exact kill-session command was emitted...
    expect(rec.commands).toContain(L(`tmux kill-session -t ${tmuxName}`))
    // ...and real behavior: the session is actually gone + registry cleaned.
    expect(await tmuxSessionExists(tmuxName)).toBe(false)
    expect(registry.loadActiveSession(sessionName)).toBeNull()
  }, 30_000) // real tmux: the 5s default flakes under load
})

describe.skipIf(!hasTmux)('LoggableSession.rename() — real rename-session + byte-identity spy', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ist-lgreal-'))
  const registry = new FileSystemRegistry({ basePath: base, prefix: 'istreal' })
  const oldName = `ren-old-${process.pid}`
  const newName = `ren-new-${process.pid}`
  const oldTmux = `istreal-${oldName}`
  const newTmux = `istreal-${newName}`

  afterAll(async () => {
    await rawKill(oldTmux)
    await rawKill(newTmux)
    rmOwnTempDir(base, 'ist-lgreal-') // own mkdtemp dir only (path-checked)
  })

  it('renames the real tmux session and emits the exact rename-session command', async () => {
    registry.initAppDir()
    execSync(`tmux new-session -d -s "${oldTmux}" bash`)
    const logDir = path.join(registry.getLogsDir(), oldName)
    fs.mkdirSync(logDir, { recursive: true })
    registry.saveActiveSession(oldName, {
      tmux_session: oldTmux,
      log_dir: logDir,
      started_at: new Date().toISOString(),
    } as ActiveSession)

    rec.commands.length = 0
    await LoggableSession.rename(oldName, newName, registry)

    expect(rec.commands).toContain(L(`tmux rename-session -t ${oldTmux} ${newTmux}`))
    expect(await tmuxSessionExists(oldTmux)).toBe(false)
    expect(await tmuxSessionExists(newTmux)).toBe(true)
    expect(registry.loadActiveSession(newName)?.tmux_session).toBe(newTmux)
  }, 30000)
})

describe.skipIf(!hasTmux)('LoggableSession.stop() — session kill goes through backend.killSession (terminal-backend ^0.5.0-beta.3)', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ist-lgreal-'))
  const registry = new FileSystemRegistry({ basePath: base, prefix: 'istreal' })
  const sessionName = `stopbk-${process.pid}`
  const tmuxName = `istreal-${sessionName}`

  afterAll(async () => {
    await rawKill(tmuxName)
    rmOwnTempDir(base, 'ist-lgreal-')
  })

  it('stop() calls backend.killSession({ session }) once on the pinned backend, and the real session is gone', async () => {
    // Caret on the 0.6 STABLE line (0.9.6+, display title support) and a 0.6.x stable is installed.
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'))
    expect(pkg.dependencies['@ist/terminal-backend']).toBe('^0.6.0')
    const installed = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', 'node_modules', '@ist', 'terminal-backend', 'package.json'), 'utf-8'),
    )
    expect(installed.version).toMatch(/^0\.6\.\d+$/)

    const { getBackend } = await import('./terminal-backend-bridge')
    const backend = await getBackend() // the cached instance stop() uses
    const killSpy = vi.spyOn(backend, 'killSession') // pass-through: the real kill still runs

    registry.initAppDir()
    execSync(`tmux new-session -d -s "${tmuxName}" bash`)
    expect(await tmuxSessionExists(tmuxName)).toBe(true)
    const logDir = path.join(registry.getLogsDir(), sessionName)
    fs.mkdirSync(logDir, { recursive: true })
    registry.saveActiveSession(sessionName, {
      tmux_session: tmuxName,
      log_dir: logDir,
      started_at: new Date().toISOString(),
    } as ActiveSession)

    try {
      await new LoggableSession(sessionName, registry).stop()
      expect(killSpy).toHaveBeenCalledTimes(1)
      expect(killSpy).toHaveBeenCalledWith({ session: tmuxName })
    } finally {
      killSpy.mockRestore()
    }
    expect(await tmuxSessionExists(tmuxName)).toBe(false)
    expect(registry.loadActiveSession(sessionName)).toBeNull()
  }, 30_000) // real tmux: the 5s default flakes under load
})
