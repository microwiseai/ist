/**
 * Golden helper (tmux-dip): turn a LEGACY shell command string into the exact argv a real bash
 * delivered to the binary. Golden tests keep the pre-migration command strings verbatim and
 * compare them, through this helper, against the argv the terminal-backend now passes to
 * execFile — a byte-identity proof of the shell→argv executor change (run → runArgv).
 *
 * Test-only (excluded from the build by tsconfig). Callers mock child_process, so the real
 * execFileSync is passed in (vi.importActual).
 */
import type { execFileSync as ExecFileSync } from 'child_process'

export function legacyArgv(execFileSync: typeof ExecFileSync, cmd: string): string[] {
  const out = execFileSync('bash', ['-c', `__argv(){ printf '%s\\0' "$@"; }; __argv ${cmd}`], {
    encoding: 'utf-8',
  }) as string
  const parts = out.split('\0')
  parts.pop() // trailing terminator
  return parts
}
