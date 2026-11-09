/**
 * @ist/messenger-status - dim-disagreement log (v0.5.0-beta.2)
 *
 * When the screen verdict differs between the dim-dropped text (stripDim) and
 * the dim-kept text (ANSI removed only), ONE line is appended to
 *   ~/.ist/logs/messenger-status/YYYY-MM-DD.jsonl   (UTC date)
 *
 * Rules:
 * - No screen contents: only the two verdicts, the session name and the version.
 * - IST_MESSENGER_EVENTLOG=0 turns it off.
 * - Every failure is swallowed: logging never affects the verdict.
 * - No retention/cleanup here (disagreements are expected to be rare).
 */

import { appendFileSync, mkdirSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

export interface VerdictSummary {
  dialog: boolean
  reason: string | null
}

export interface DimDisagreeRecord {
  v: 1
  ts: string
  session: string | null
  stripped: VerdictSummary
  kept: VerdictSummary
  ver: string | null
}

let cachedVer: string | null | undefined
function packageVersion(): string | null {
  if (cachedVer !== undefined) return cachedVer
  try {
    // dist/eventlog.js and src/eventlog.ts both sit one level below package.json
    cachedVer = String(JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8')).version)
  } catch {
    cachedVer = null
  }
  return cachedVer
}

/** Directory of the log (resolved per call so tests can point HOME at a temp dir) */
export function dimDisagreeLogDir(): string {
  return join(homedir(), '.ist', 'logs', 'messenger-status')
}

/** Append one disagreement line. Never throws. */
export function logDimDisagree(
  session: string | undefined,
  stripped: VerdictSummary,
  kept: VerdictSummary
): void {
  try {
    if (process.env.IST_MESSENGER_EVENTLOG === '0') return
    const now = new Date()
    const rec: DimDisagreeRecord = {
      v: 1,
      ts: now.toISOString(),
      session: session ?? null,
      stripped,
      kept,
      ver: packageVersion(),
    }
    const dir = dimDisagreeLogDir()
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, `${now.toISOString().slice(0, 10)}.jsonl`), JSON.stringify(rec) + '\n')
  } catch {
    // ignored: logging must not affect the verdict
  }
}
