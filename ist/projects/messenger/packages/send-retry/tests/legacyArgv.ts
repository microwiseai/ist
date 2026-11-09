/**
 * Independent oracle for the byte-identity golden: ask a REAL bash which argv the legacy
 * `exec(<string>)` command line produced. `tmux` is shadowed by a function that prints its
 * arguments NUL-separated, so nothing is executed. Returns ['tmux', ...args].
 */
import { execFileSync } from 'node:child_process'

export function legacyArgv(legacy: string): string[] {
  if (!legacy.startsWith('tmux ')) throw new Error(`not a tmux command: ${legacy}`)
  const out = execFileSync('bash', ['-c', `tmux() { printf '%s\\0' "$@"; }; ${legacy}`], { encoding: 'utf-8' })
  return ['tmux', ...out.split('\0').slice(0, -1)]
}
