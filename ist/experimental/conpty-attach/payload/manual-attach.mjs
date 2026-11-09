/**
 * L3 — MANUAL smoke (PLAN §6). The one thing L1/L2 cannot cover: real console raw/VT rendering to a
 * physical Windows terminal. A human runs this in a real Windows Terminal / conhost.
 *
 * PREREQUISITES:
 *   1. A supervisor daemon is running and listening on the default pipe (or pass --pipe).
 *   2. A session already exists (create it via the daemon / ConPtyBackend), e.g. name `demo`.
 *
 * RUN (in a real Windows terminal, NOT piped):
 *   node manual-attach.mjs --name demo [--pipe \\.\pipe\ist-terminal-supervisor]
 *
 * EXPECTED:
 *   - the current screen of the session paints immediately
 *   - typing is echoed by the remote shell (line-input/echo are OFF locally → the shell drives echo)
 *   - arrow keys / Ctrl-C reach the child (VT input)
 *   - resizing the window: prints the "resize ignored (no wire op)" notice until w1 lands it
 *   - Ctrl-]  detaches WITHOUT killing the session; console mode is restored (shell prompt normal)
 *
 * This script requires @ist/conpty-attach to be importable (run from the package dir or a staging
 * dir with node_modules/@ist/conpty-attach). It is NOT part of automated CI — record the outcome by
 * hand.
 */
import { attach } from '@ist/conpty-attach'

function arg(flag, def) {
  const i = process.argv.indexOf(flag)
  return i >= 0 ? process.argv[i + 1] : def
}

const name = arg('--name')
if (!name) {
  console.error('usage: node manual-attach.mjs --name <session> [--pipe <path>]')
  process.exit(2)
}
const pipePath = arg('--pipe')

console.error(`[manual] attaching to "${name}" — press Ctrl-] to detach`)
attach({ name, pipePath })
  .then((reason) => {
    console.error(`\n[manual] detached (${reason}). session left running.`)
    process.exit(0)
  })
  .catch((e) => {
    console.error(`[manual] error: ${e.message}`)
    process.exit(1)
  })
