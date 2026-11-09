/**
 * @ist/terminal-backend/testing — TEST-ONLY seams (task 13 stage 5b). The tmux executor seam
 * (inject a recording/failing CommandExecutor via `exec`) and the shell-word helpers used to
 * compare legacy argv. arch-lint allows this entry from test files only; production code must not
 * import it (the root re-exports stay for 0.4 compatibility and are frozen in the baseline).
 */
export { defaultExecutor, type CommandExecutor, type ExecResult, type ExecOptions } from './exec.js'
export { dqUnescape, shellWords, ShellSyntaxError } from './tmux/shellWords.js'
