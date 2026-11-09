/**
 * Test utilities (not built: tsconfig excludes *.testutil.ts).
 *
 * - legacyArgv(cmd): the argv a REAL bash produced from a ≤0.4.1 `exec` string — the independent
 *   oracle for "tmux gets byte-identical arguments" (same approach as terminal-backend's
 *   legacyArgv.testutil.ts). Globbing is off; nothing is executed but printf.
 * - fakeExecutor(): a CommandExecutor (`runArgv`) that records calls instead of running tmux.
 */
import { spawnSync } from 'child_process'
import type { CommandExecutor, ExecResult } from '@ist/terminal-backend'

/** `tmux <words>` legacy shell string → the argv tmux received (without the leading 'tmux'). */
export function legacyArgv(cmd: string): string[] {
  if (!cmd.startsWith('tmux ')) throw new Error(`not a tmux command: ${cmd}`)
  const r = spawnSync('bash', ['-c', `set -f; set -- ${cmd.slice(5)}; printf '%s\\0' "$@"`], { encoding: 'utf-8' })
  if (r.status !== 0) throw new Error(`bash failed for ${cmd}: ${r.stderr}`)
  return r.stdout.split('\0').slice(0, -1)
}

export interface FakeCall { file: string; args: string[] }

export interface FakeExecutor extends CommandExecutor {
  calls: FakeCall[]
  /** argv of every tmux call */
  argvs(): string[][]
  reset(): void
}

/**
 * respond(args) → stdout string, or throws to make the call fail (like a non-zero tmux exit).
 * Default: '' for every call.
 */
export function fakeExecutor(respond: (args: string[]) => string = () => ''): FakeExecutor {
  const calls: FakeCall[] = []
  return {
    calls,
    argvs: () => calls.filter((c) => c.file === 'tmux').map((c) => c.args),
    reset: () => { calls.length = 0 },
    async runArgv(file: string, args: string[]): Promise<ExecResult> {
      calls.push({ file, args: [...args] })
      return { stdout: respond(args), stderr: '' }
    },
  }
}
