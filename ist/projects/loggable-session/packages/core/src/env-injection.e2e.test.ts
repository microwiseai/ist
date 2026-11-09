/**
 * Mechanism-A env-injection E2E — REAL tmux, session-local `new-session -e`.
 *
 * Reproduces the retired xenv E2E intent against the upstreamed isesh path:
 *   LoggableSession.start({ envVars }) → linuxCreateInput(argv, env) → TmuxBackend `new-session -e`
 *   → the pane's ROOT process /proc/self/environ actually carries the injected vars.
 *
 * Proves:
 *   1. injected CLAUDE_CODE_* reaches the real pane root process environ (create-time -e).
 *   2. session-LOCAL: a second session started WITHOUT --env-var never sees the key
 *      (no global set-environment → no cross-session leak / race).
 *
 * The IST_ hygiene-deny is enforced one layer up (sesh-session handleStart) and covered by
 * env-hygiene.test.ts — a denied key never reaches this layer.
 *
 * Uses a STUB adapter whose `command` is a temp script that dumps its own environ, so no real
 * (interactive) CLI binary is needed. Skips when tmux is absent. Self-cleaning.
 */
import { describe, it, expect, afterAll } from 'vitest'
import { execSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { LoggableSession } from './LoggableSession'
import { FileSystemRegistry } from './registry/FileSystemRegistry'
import { AdapterRegistry } from './adapter-shim'
import { isolateTmux, killTestSession, rmOwnTempDir } from './test-support/test-cleanup'

// Real-tmux tests run on an ISOLATED server only (README "real-tmux 시험 주의"): TMUX removed from
// this process env + an existing mkdtemp TMUX_TMPDIR. LoggableSession.start and its detached
// streamers inherit it.
const iso = isolateTmux()

let hasTmux = false
try {
  execSync('which tmux', { stdio: 'ignore' })
  hasTmux = true
} catch {
  hasTmux = false
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ist-envinj-'))
const dumpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ist-envinj-dump-'))
const prefix = 'istenvinj'

// Stub CLI: a script that writes its own /proc/self/environ to a per-session file, then idles so
// the tmux session stays alive long enough to read it. The file path is derived from a marker env
// the launcher always sets (session name marker not available on Linux, so we key off the argv).
const STUB_CMD = path.join(dumpDir, 'stub-cli.sh')
fs.writeFileSync(
  STUB_CMD,
  `#!/bin/sh
# $1 = dump file path (passed as the adapter's sole arg)
cat /proc/self/environ > "$1"
sleep 5
`,
  { mode: 0o755 },
)

function makeStubAdapter(dumpFile: string) {
  // Minimal IAICliAdapter surface actually exercised by LoggableSession.start on Linux/detach:
  // command (preflight `which`), buildArgs (argv), generateSessionId (skipped — we pass one).
  return {
    type: 'stub',
    displayName: 'stub',
    command: STUB_CMD,
    defaultArgs: [],
    buildArgs: () => [STUB_CMD, dumpFile],
    buildCommand: () => `${STUB_CMD} ${dumpFile}`,
    getSessionIdArg: () => undefined,
    supportsFeature: () => false,
    getDisplayConfig: () => ({}),
    getStatusPatternProvider: () => ({ getStatusPatterns: () => [] }),
    generateSessionId: async () => 'stub-sid',
    getStartupPromptHandlers: () => [],
  } as any
}

const started: string[] = []
// Session cleanup through the backend (README: no direct `tmux kill-session`).
const rawKill = (tmuxName: string) => killTestSession(tmuxName)

afterAll(async () => {
  for (const n of started) await rawKill(n)
  // Own mkdtemp dirs only (path-checked before deleting).
  rmOwnTempDir(base, 'ist-envinj-')
  rmOwnTempDir(dumpDir, 'ist-envinj-dump-')
  await iso.teardown()
})

async function readDump(file: string, tries = 40): Promise<string> {
  for (let i = 0; i < tries; i++) {
    if (fs.existsSync(file) && fs.statSync(file).size > 0) {
      // environ is NUL-separated
      return fs.readFileSync(file, 'utf-8').split('\0').join('\n')
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  return ''
}

describe.skipIf(!hasTmux)('mechanism-A env-injection — real tmux /proc/environ', () => {
  it('injects CLAUDE_CODE_* into the pane root, and stays session-local', async () => {
    const registry = new FileSystemRegistry({ basePath: base, prefix })
    registry.initAppDir()

    // --- Session 1: WITH --env-var ---
    const name1 = `withenv-${process.pid}`
    const dump1 = path.join(dumpDir, `${name1}.env`)
    AdapterRegistry.register(makeStubAdapter(dump1))
    started.push(`${prefix}-${name1}`)

    await new LoggableSession(name1, registry).start({
      detach: true,
      cliType: 'stub',
      claudeSessionId: 'sid-1',
      envVars: { CLAUDE_CODE_FOO: 'bar', CLAUDE_CODE_BAZ: 'qux' },
    })

    const environ1 = await readDump(dump1)
    expect(environ1, 'pane root environ should be captured').not.toBe('')
    // (1) injected vars reached the REAL pane root process environ
    expect(environ1).toContain('CLAUDE_CODE_FOO=bar')
    expect(environ1).toContain('CLAUDE_CODE_BAZ=qux')

    // --- Session 2: WITHOUT --env-var (session-locality check) ---
    const name2 = `noenv-${process.pid}`
    const dump2 = path.join(dumpDir, `${name2}.env`)
    // Re-register stub pointing at dump2 (same 'stub' type, new dump target).
    AdapterRegistry.register(makeStubAdapter(dump2))
    started.push(`${prefix}-${name2}`)

    await new LoggableSession(name2, registry).start({
      detach: true,
      cliType: 'stub',
      claudeSessionId: 'sid-2',
      // no envVars
    })

    const environ2 = await readDump(dump2)
    expect(environ2, 'second pane root environ should be captured').not.toBe('')
    // (2) the injected key is NOT visible in a session that did not request it → session-local,
    //     no global tmux env leak (the exact hazard mechanism B had).
    expect(environ2).not.toContain('CLAUDE_CODE_FOO')
    expect(environ2).not.toContain('CLAUDE_CODE_BAZ')
  }, 30_000) // real tmux + process spawns: the 5s default flakes under load (see commit)
})
