/**
 * Shell escaping for the Linux tmux session-launch path (T-b2).
 *
 * loggable launches a CLI in a tmux pane. The command reaches the CLI through TWO shell
 * parses, so a single escape is not enough:
 *   L1: TmuxBackend runs `sh -c 'tmux new-session -d -s <name> <cmdArg>'` (child_process.exec).
 *   L2: tmux runs <cmdArg> in the new pane via the pane shell.
 *
 * The old path avoided this by writing an exec-script to /tmp (buildCommand's shell string).
 * T-b2 replaces that with adapter.buildArgs() (a CLEAN argv — raw, unquoted, unsplit values)
 * escaped here. This closes the adapter shell-injection hole AND fixes robustness bugs
 * (spaces / `$` / quotes in values, path traversal), proven byte-intact against real tmux.
 *
 * Construction (verified): sessionName and each argv element are POSIX single-quoted (L2-safe),
 * then the whole pane command is single-quoted again (L1-safe). Single quotes are the only
 * POSIX metacharacter that survives inside single quotes, handled via the `'\''` idiom.
 */

/** POSIX single-quote `s` so it is exactly one literal word to a POSIX shell. */
export function shellQuote(s: string): string {
  return `'` + s.replace(/'/g, `'\\''`) + `'`
}

/**
 * The pane command tmux runs (L2), built from a clean argv. Each element single-quoted so
 * values with spaces/`$`/quotes/backticks/`$()` are passed literally, never expanded or executed.
 */
export function buildPaneCommand(argv: readonly string[]): string {
  return argv.map(shellQuote).join(' ')
}

/**
 * The command ARGUMENT to hand to `backend.createSession({ command })` on Linux. It is the
 * L2 pane command wrapped once more for the outer `sh -c` (L1) that runs tmux. Pair with the
 * loggable TmuxBackend option `quoteCommand: false` (loggable owns the quoting here).
 *
 * Result shape: `'<single-quoted pane command>'` → after L1 unwraps, tmux receives the L2
 * pane command as one argument; after L2 parses, the CLI receives the raw argv.
 */
export function tmuxCommandArg(argv: readonly string[]): string {
  return shellQuote(buildPaneCommand(argv))
}
