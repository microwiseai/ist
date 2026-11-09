/**
 * Injectable command executor.
 *
 * TmuxBackend runs tmux through this indirection so that:
 *   1. Unit tests can assert the EXACT argv emitted (byte-identity golden).
 *   2. The real executor is a thin promisified `execFile` — an ARGV, never a shell string
 *      (0.4.0: removes the `$()` / backtick injection path of the old `exec` string form).
 */

import { execFile } from 'child_process'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

export interface ExecResult {
  stdout: string
  stderr: string
}

export interface ExecOptions {
  maxBuffer?: number
  /**
   * Overrides the CHILD PROCESS environment for this one invocation. Omitted → the child
   * inherits the current process env. Used by the cold-start env-leak guard (D2): the tmux
   * `new-session` that boots the server must run with sensitive vars stripped, so they are never
   * promoted to the server global environment (see TmuxBackend.coldStartEnvDeny).
   */
  env?: NodeJS.ProcessEnv
  /**
   * Kill the child (SIGKILL) and reject after this many ms. Omitted → no timeout (legacy).
   * The rejection carries `timedOut: true` so backends can raise TerminalTimeoutError.
   */
  timeoutMs?: number
}

export interface CommandExecutor {
  /**
   * Run `file` with an ARGV array — no shell (child_process.execFile semantics). Must reject on
   * non-zero exit so the try/catch semantics of the legacy wrappers are preserved.
   */
  runArgv(file: string, args: string[], options?: ExecOptions): Promise<ExecResult>
  /**
   * @deprecated 0.4.0 — shell-string execution is no longer used by any backend (it was the
   * injection path). Kept optional only so executors written for ≤0.3 still typecheck; it is
   * never called. Implement `runArgv`.
   */
  run?(command: string, options?: ExecOptions): Promise<ExecResult>
}

/**
 * Default executor: promisified child_process.execFile, utf-8, 1MB buffer (matches the
 * legacy session-guard / sbot maxBuffer default). No shell.
 */
export const defaultExecutor: CommandExecutor = {
  async runArgv(file, args, options) {
    try {
      const { stdout, stderr } = await execFileAsync(file, args, {
        encoding: 'utf-8',
        maxBuffer: options?.maxBuffer ?? 1024 * 1024,
        // Only pass `env` when explicitly provided so the default path inherits process.env.
        ...(options?.env ? { env: options.env } : {}),
        // Only when requested: execFile's own timeout kills the child with SIGKILL.
        ...(options?.timeoutMs ? { timeout: options.timeoutMs, killSignal: 'SIGKILL' as const } : {}),
      })
      return { stdout: String(stdout), stderr: String(stderr) }
    } catch (e) {
      const err = e as NodeJS.ErrnoException & { killed?: boolean; signal?: string; timedOut?: boolean }
      if (options?.timeoutMs && err.killed && err.signal === 'SIGKILL') err.timedOut = true
      throw err
    }
  },
}
