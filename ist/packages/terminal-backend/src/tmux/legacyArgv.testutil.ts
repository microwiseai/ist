/**
 * Test oracle for the 0.4.0 argv migration: what argv did the LEGACY shell string hand to the
 * program? Parsed by a REAL bash (independent of shellWords.ts, so the lock is not circular):
 * the string's words are fed to `printf '%s\0'`, which echoes each resulting argument
 * NUL-separated. Redirects such as `2>/dev/null` are consumed by bash (they never were arguments).
 *
 * Only for test-controlled literal strings (bash really evaluates them — never pass untrusted
 * input). Excluded from the build (tsconfig: *.testutil.ts).
 */
import { execFileSync } from 'child_process'

/** `tmux has-session -t "=x" 2>/dev/null` → ['tmux', 'has-session', '-t', '=x'] */
export function legacyArgv(command: string): string[] {
  const out = execFileSync('bash', ['-c', `printf '%s\\0' ${command}`], { encoding: 'utf-8' })
  const parts = out.split('\0')
  parts.pop() // trailing terminator
  return parts
}

/** A recorded argv call rendered as one array: [file, ...args]. */
export type Call = string[]
