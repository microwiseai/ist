/**
 * Test cleanup helpers (workspace rules, README "시험에서 세션 정리").
 *
 * - rmOwnTempDir: a test may delete ONLY a directory it created itself with
 *   fs.mkdtempSync(path.join(os.tmpdir(), prefix)). The path is checked in code before deleting:
 *   it must be a direct child of os.tmpdir() whose name is `prefix` + the mkdtemp suffix.
 *   Anything else throws and nothing is deleted.
 * - killTestSession: sessions are closed through the backend (backend.killSession), never by
 *   running `tmux kill-session` / `kill-server` directly. Exact-match target (`=name`).
 *   Errors (already gone) are swallowed.
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

export function rmOwnTempDir(dir: string, prefix: string): void {
  const resolved = path.resolve(dir)
  const name = path.basename(resolved)
  const okParent = path.dirname(resolved) === path.resolve(os.tmpdir())
  const okName = prefix.length > 0 && name.startsWith(prefix) && name.length > prefix.length
  if (!okParent || !okName) {
    throw new Error(`rmOwnTempDir: refusing to delete '${dir}' (not an mkdtemp dir of prefix '${prefix}' under ${os.tmpdir()})`)
  }
  fs.rmSync(resolved, { recursive: true, force: true })
}

export async function killTestSession(name: string): Promise<void> {
  const mod = await import('@ist/terminal-backend')
  const backend = mod.pickBackend({ tmux: { prefix: '' }, conpty: { prefix: '' } })
  try {
    await backend.killSession({ session: name })
  } catch {
    /* already gone */
  }
}

/**
 * Isolated tmux server for a real-tmux test FILE (README "real-tmux 시험 주의").
 *
 * $TMUX (set in every worker shell) makes tmux ignore TMUX_TMPDIR and reach the REAL server, so:
 * remove TMUX from this test process's env and point TMUX_TMPDIR at an EXISTING fresh mkdtemp dir.
 * Every tmux call of this process and of its children (detached streamers, panes) then talks to a
 * private server at <dir>/tmux-UID/default. Call once at module top level, before any tmux use
 * (vitest runs each file in its own process).
 *
 * teardown(): closes every session left on the isolated server via backend.killSession (the
 * server then exits on its own), restores the env, and deletes the dir (rmOwnTempDir-guarded).
 */
export function isolateTmux(): { dir: string; teardown: () => Promise<void> } {
  const saved = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), ISO_PREFIX))
  delete process.env.TMUX
  process.env.TMUX_TMPDIR = dir
  return {
    dir,
    teardown: async () => {
      // Still isolated here: list/kill only touch the private server.
      const mod = await import('@ist/terminal-backend')
      const backend = mod.pickBackend({ tmux: { prefix: '' }, conpty: { prefix: '' } })
      for (const s of await backend.listSessions()) {
        try {
          await backend.killSession({ session: s.name })
        } catch {
          /* gone */
        }
      }
      if (saved.TMUX === undefined) delete process.env.TMUX
      else process.env.TMUX = saved.TMUX
      if (saved.TMUX_TMPDIR === undefined) delete process.env.TMUX_TMPDIR
      else process.env.TMUX_TMPDIR = saved.TMUX_TMPDIR
      rmOwnTempDir(dir, ISO_PREFIX)
    },
  }
}

export const ISO_PREFIX = 'ist-tmuxiso-'
