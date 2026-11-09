/**
 * Notices from the gatekeeper to MANAGER sessions (e.g. CLI-ALLOW-ADDED).
 * This is the only messaging the gatekeeper does: `imessenger send <manager> <text>`
 * — a message, never an answer to a prompt (no approve / approve-key / cancel,
 * no tmux keys). Kept apart from core/deps so the "no input path" test stays exact.
 */
import { readFileSync, readdirSync, statSync } from 'fs'
import type { WatchFs } from './cliAllowWatch.js'
import { imessengerSend, smonFrom, type ExecFile } from '../messenger/cliSend.js'

export const GATEKEEPER_FROM = smonFrom('gatekeeper')

/** Throws on failure; exit code 3 (undelivered) is detected by the caller via isUndelivered. */
export function sendNotice(to: string, text: string, exec?: ExecFile): boolean {
  imessengerSend(to, text, GATEKEEPER_FROM, exec)
  return true
}

export const realWatchFs: WatchFs = {
  stat: (p) => {
    try {
      const s = statSync(p)
      return s.isFile() ? { mtimeMs: s.mtimeMs } : null
    } catch {
      return null
    }
  },
  readFile: (p) => {
    try { return readFileSync(p, 'utf-8') } catch { return null }
  },
  listDir: (p) => {
    try {
      return readdirSync(p, { withFileTypes: true }).map((d) => ({ name: d.name, dir: d.isDirectory(), symlink: d.isSymbolicLink() }))
    } catch {
      return []
    }
  },
}
