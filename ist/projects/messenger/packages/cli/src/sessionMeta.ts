/**
 * The CLI a session runs, from its sesh config (`~/.ist/sesh/configs/<name>.json`, field `cli`),
 * instead of guessing it from the screen banner.
 *
 *   cli "claude" → 'claude', "codex" → 'codex', any other value (agy, copilot, cursor, gemini, …)
 *   → 'other'. No file, no field, unreadable or malformed → null: nothing is passed and
 *   send-retry keeps its own detection. Default (claude) sessions have no `cli` field.
 */
import { readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

export type SessionCli = 'claude' | 'codex' | 'other'

export interface SessionMetaIo {
  /** File contents, or null when it cannot be read */
  readFile(path: string): string | null
  home(): string
}

export const realSessionMetaIo: SessionMetaIo = {
  readFile: (p) => { try { return readFileSync(p, 'utf-8') } catch { return null } },
  home: () => process.env.HOME || homedir(),
}

/** Known tmux prefixes of sesh sessions (the config is keyed by the bare name). */
const PREFIXES = ['ist--', 'logsession-']

/** Sesh session name for a target / tmux session name; null when it cannot be a config name. */
export function seshName(name: string): string | null {
  let n = name
  for (const p of PREFIXES) if (n.startsWith(p)) { n = n.slice(p.length); break }
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n) && !n.includes('..') ? n : null
}

export function sessionCli(name: string, io: SessionMetaIo = realSessionMetaIo): SessionCli | null {
  const n = seshName(name)
  if (!n) return null
  const raw = io.readFile(join(io.home(), '.ist', 'sesh', 'configs', `${n}.json`))
  if (raw === null) return null
  let cfg: unknown
  try { cfg = JSON.parse(raw) } catch { return null }
  if (!cfg || typeof cfg !== 'object') return null
  const cli = (cfg as { cli?: unknown }).cli
  if (typeof cli !== 'string' || cli.trim() === '') return null
  const v = cli.trim().toLowerCase()
  return v === 'claude' ? 'claude' : v === 'codex' ? 'codex' : 'other'
}
