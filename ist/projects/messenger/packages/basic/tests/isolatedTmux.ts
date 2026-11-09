// Copied from @ist/send-retry tests/isolatedTmux.ts @ bf9729c (same rules; keep in sync).
/**
 * Private tmux server for real-tmux tests (win-dev tmux-dip README, "real-tmux 시험 주의").
 *
 * The real server holds every manager/worker session: tests must never touch it — a failed test
 * leaves sessions behind, and `set-option -g` applies server-wide. Workers run inside tmux, and
 * with `$TMUX` set tmux IGNORES `TMUX_TMPDIR`; a TMUX_TMPDIR that does not exist falls back to the
 * default socket (= the real server). So, at import time (before any tmux call of the file):
 *   - `TMUX` is deleted from process.env and `TMUX_TMPDIR` is set to a fresh, EXISTING mkdtemp dir
 *     → the library under test (execFile, inherits process.env) talks to the private server;
 *   - this helper's own tmux calls name the private socket explicitly (`-S <socket>`).
 * `verify()` (call it in beforeAll) fails CLOSED: it starts a probe session on the explicit socket
 * and requires that a plain env-routed `tmux` call reports that same socket — otherwise it throws
 * before any test session is created.
 * Cleanup: `backend.killSession()` per session (TmuxBackend over a `-S <socket>` executor), and in
 * `teardown()` a final `kill-server` on `-S <socket>` only (owner-approved, 2026-10-30), then the dir
 * is removed. Vitest runs each test file in its own worker, so the env change stays in that file.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ITerminalBackend } from '@ist/terminal-backend'

const execFileP = promisify(execFile)

export interface IsolatedTmux {
  /** the private TMUX_TMPDIR */
  dir: string
  /** the private server's socket (`<dir>/tmux-<uid>/default`) */
  socket: string
  /** `tmux -S <socket> …args` */
  tmux(args: string[]): Promise<{ stdout: string; stderr: string }>
  /** new-session -d on the private socket; the name is tracked for cleanup */
  newSession(name: string, args?: string[]): Promise<string>
  /** probe the routing; throws (fail closed) if env-routed tmux is not the private server */
  verify(): Promise<void>
  /** backend.killSession() for every tracked session (afterEach) */
  killAll(): Promise<void>
  /** killAll + kill-server -S <socket> + rm dir (afterAll) */
  teardown(): Promise<void>
}

export function isolateTmux(prefix: string): IsolatedTmux {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `${prefix}-`)))
  delete process.env.TMUX
  delete process.env.TMUX_PANE
  process.env.TMUX_TMPDIR = dir
  // the socket dir tmux would create under TMUX_TMPDIR — `-S` does not create it, so make it (0700)
  const sockDir = join(dir, `tmux-${process.getuid?.() ?? 0}`)
  mkdirSync(sockDir, { mode: 0o700 })
  const socket = join(sockDir, 'default')
  // unix socket paths are limited (~107 bytes); a longer one cannot be the private server
  if (Buffer.byteLength(socket) > 100) throw new Error(`isolatedTmux: socket path too long (${socket}) — set a short TMPDIR`)
  const live = new Set<string>()
  const tmux = (args: string[]) => execFileP('tmux', ['-S', socket, ...args])
  let backendP: Promise<ITerminalBackend> | undefined
  const backend = () => (backendP ??= import('@ist/terminal-backend').then(({ TmuxBackend }) =>
    new TmuxBackend({
      prefix: '', exactMatch: true, quoteTarget: false, hasSessionRedirect: false,
      exec: { runArgv: (file: string, args: string[], opts?: unknown) =>
        execFileP(file, ['-S', socket, ...args], opts as object) as Promise<{ stdout: string; stderr: string }> } as never,
    })))

  return {
    dir,
    socket,
    tmux,
    async newSession(name, args = []) {
      await tmux(['new-session', '-d', '-s', name, ...args])
      live.add(name)
      return name
    },
    async verify() {
      // The probe also stays as an ANCHOR until teardown(): a tmux server exits when its last
      // session is killed, and a new-session racing that shutdown fails ("server exited
      // unexpectedly") — on the shared real server there was always another session.
      const probe = `iso-anchor-${process.pid}`
      await tmux(['new-session', '-d', '-s', probe, 'sleep', '86400'])
      try {
        // env-routed (no -S), like the library under test: must land on the private socket
        const { stdout } = await execFileP('tmux', ['display-message', '-p', '-t', `=${probe}:`, '#{socket_path}'])
        if (stdout.trim() !== socket) throw new Error(`isolatedTmux: env-routed tmux uses ${stdout.trim()}, not ${socket}`)
      } catch (e) {
        await tmux(['kill-server']).catch(() => {})
        throw new Error(`isolatedTmux: private tmux server not reachable via env — refusing to run real-tmux tests (${(e as Error).message})`)
      }
    },
    async killAll() {
      const b = await backend()
      for (const s of [...live]) {
        try { await b.killSession({ session: s }) } catch { /* already gone */ }
        live.delete(s)
      }
    },
    async teardown() {
      await this.killAll()
      // last resort for anything a failed test left: the PRIVATE socket only (explicit -S)
      await tmux(['kill-server']).catch(() => {})
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
