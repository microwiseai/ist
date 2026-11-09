/**
 * Golden-test helper for the @ist/terminal-backend 0.4.0 argv executor (`run` → `runArgv`).
 *
 * The goldens keep their LEGACY `tmux ...` command strings verbatim. Before 0.4.0 those strings
 * went through a shell (`exec`), so the argv tmux actually received was whatever bash parsed out
 * of them. `legacyArgv` asks a REAL bash for exactly that argv (independent oracle), so asserting
 * `recorded argv === legacyArgv(legacyString)` proves the bytes reaching tmux are unchanged.
 *
 * Shell redirections such as `2>/dev/null` are consumed by bash (not argv), as before.
 * Only use with test-controlled strings.
 */
import { execFileSync } from 'child_process'
import type { CommandExecutor, ExecResult } from '@ist/terminal-backend'

export interface ArgvCall {
  file: string
  args: string[]
}

/** argv bash produced for a legacy `exec(cmd)` string → { file, args }. */
export function legacyArgv(cmd: string): ArgvCall {
  const out = execFileSync('bash', ['-c', `printf '%s\\0' ${cmd}`], { encoding: 'utf-8' })
  const words = out.split('\0')
  words.pop()
  const [file, ...args] = words
  return { file, args }
}

/** A recording runArgv executor (0.4.0 seam). `run` is intentionally absent. */
export function argvRecorder(
  respond: (call: ArgvCall) => ExecResult = () => ({ stdout: '', stderr: '' })
): { calls: ArgvCall[]; exec: CommandExecutor } {
  const calls: ArgvCall[] = []
  const exec: CommandExecutor = {
    async runArgv(file: string, args: string[]): Promise<ExecResult> {
      const call = { file, args: [...args] }
      calls.push(call)
      return respond(call)
    },
  }
  return { calls, exec }
}
