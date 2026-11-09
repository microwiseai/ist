/**
 * F2 live-attach diagnostic sink (env-gated, additive, default OFF).
 *
 * Set `IST_ATTACH_DIAG=1` to make the real attach process record — to BOTH stderr and a temp file
 * (`<os.tmpdir()>/ist-attach-diag.log`) — the exact signals that decide whether keystrokes reach a
 * session: the console `[isTTY / setRawMode / isRaw(pre→post)]` state and a forwarded-byte counter.
 * The file channel survives the raw-mode screen repaint and is pullable over SSH after the run.
 *
 * Non-destructive: when the flag is unset every function is a no-op — zero behavior change on any OS.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** True when the operator opted into live-attach diagnostics. */
export function diagEnabled(): boolean {
  const v = process.env.IST_ATTACH_DIAG
  return v === '1' || v === 'true'
}

/**
 * Absolute path of the diagnostic log file. Honors `IST_ATTACH_DIAG_FILE` so an unattended driver
 * can point it at a cross-user-readable path (the web integrated terminal may run as a different
 * user than the SSH channel that reads the log back). Defaults to `<os.tmpdir()>/ist-attach-diag.log`.
 */
export function diagFile(): string {
  return process.env.IST_ATTACH_DIAG_FILE || path.join(os.tmpdir(), 'ist-attach-diag.log')
}

/** Append one diagnostic line to the temp log (best-effort; never throws). No-op unless enabled. */
export function appendDiagFile(msg: string): void {
  if (!diagEnabled()) return
  try {
    fs.appendFileSync(diagFile(), `[attach-diag] ${msg}\n`)
  } catch {
    /* best-effort: temp not writable → stderr copy (emitted by the caller's log) still stands */
  }
}
