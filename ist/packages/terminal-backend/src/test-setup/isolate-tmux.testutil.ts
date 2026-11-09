/**
 * vitest setupFile — every test worker gets its OWN tmux server (campaign rule, README
 * "real-tmux 시험 주의"; sesh-mgr finding):
 *   - Workers run inside tmux sessions, and while $TMUX is set tmux IGNORES TMUX_TMPDIR → tests
 *     would attach to the REAL server (managers/workers; `set-option -g` would hit all of them).
 *   - So: delete TMUX from this worker's env (all child processes — backend executor, test-side
 *     execSync('tmux …') — inherit it) and point TMUX_TMPDIR at a fresh, EXISTING mkdtemp dir
 *     (a non-existent dir silently falls back to the default socket).
 *   - Guard: before any test runs, prove the resolved socket lives in that dir; otherwise abort.
 *   - Teardown: kill only the sessions on the isolated server via backend.killSession() (no
 *     kill-server); the server exits with its last session; then remove our own temp dir.
 *
 * Excluded from the build (*.testutil.ts).
 */
import { afterAll } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { TmuxBackend } from '../tmux/TmuxBackend.js'

delete process.env.TMUX
delete process.env.TMUX_PANE
// Short socket dir (unix socket paths are capped at ~104 bytes): /tmp/claude-<uid>/tmx-XXXXXX.
const base = join(tmpdir(), `claude-${process.getuid?.() ?? 'u'}`)
mkdirSync(base, { recursive: true, mode: 0o700 })
const dir = mkdtempSync(join(base, 'tmx-'))
process.env.TMUX_TMPDIR = dir

let hasTmux = true
try {
  execFileSync('which', ['tmux'], { stdio: 'ignore' })
} catch {
  hasTmux = false
}

if (hasTmux) {
  // Start a throwaway probe session (on whatever server tmux resolves), read its socket path,
  // kill only that session, and verify the socket is under our dir.
  const probe = 'ist-tb-isolation-probe'
  execFileSync('tmux', ['new-session', '-d', '-s', probe, 'sleep', '30'], { stdio: 'ignore' })
  const socket = execFileSync('tmux', ['display-message', '-p', '-t', `=${probe}:`, '#{socket_path}'], { encoding: 'utf8' }).trim()
  execFileSync('tmux', ['kill-session', '-t', `=${probe}`], { stdio: 'ignore' })
  if (!socket.startsWith(dir)) {
    throw new Error(`tmux test isolation FAILED: socket ${socket} is not under ${dir} — refusing to run against a real server`)
  }
}

afterAll(async () => {
  if (hasTmux) {
    const b = new TmuxBackend({ prefix: '' })
    for (const s of await b.listSessions()) {
      await b.killSession({ session: s.name }).catch(() => {})
    }
  }
  rmSync(dir, { recursive: true, force: true }) // our own mkdtemp dir only
})
