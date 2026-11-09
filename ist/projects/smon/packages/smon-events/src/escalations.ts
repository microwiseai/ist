/**
 * Escalation detail files: metadata only.
 *
 * smon-core writes <dir>/<session>-<YYYYMMDD>-<HHMMSS>-<ms>.txt (UTC; session
 * sanitized to [\w.-]). This module parses the FILE NAME and stats the size —
 * it NEVER opens or reads a file body (bodies may contain screen/command text).
 */

import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { type RangeBound } from './events.js'
import { toBound } from './internal.js'

export function defaultEscalationDir(): string {
  return join(homedir(), '.ist', 'smon', 'escalations')
}

export interface EscalationMeta {
  /** session name as stored in the file name (sanitized: chars outside [\w.-] became '_') */
  session: string
  /** ISO UTC ms, from the file name */
  ts: string
  /** bytes */
  size: number
  path: string
}

const FILE_NAME = /^(.+)-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})\.txt$/

/** Parse `<session>-<YYYYMMDD>-<HHMMSS>-<ms>.txt`; null when it does not match. Pure. */
export function parseEscalationFileName(name: string): { session: string; ts: string } | null {
  const m = FILE_NAME.exec(name)
  if (!m) return null
  const [, session, y, mo, d, h, mi, s, ms] = m
  const ts = `${y}-${mo}-${d}T${h}:${mi}:${s}.${ms}Z`
  const t = Date.parse(ts)
  if (!Number.isFinite(t) || new Date(t).toISOString() !== ts) return null
  return { session, ts }
}

export interface ListEscalationsOptions {
  /** Inclusive: Date | ISO | 'YYYY-MM-DD' (= start of that UTC day). Omitted = unbounded. */
  from?: RangeBound
  /** Inclusive: Date | ISO | 'YYYY-MM-DD' (= end of that UTC day). Omitted = unbounded. */
  to?: RangeBound
  /** default ~/.ist/smon/escalations */
  dir?: string
}

/** List escalation file metadata in [from, to] (same bound rule as readEvents), sorted by ts. Invalid bound ⇒ []. Never throws (missing dir ⇒ []). */
export async function listEscalations(opts: ListEscalationsOptions = {}): Promise<EscalationMeta[]> {
  const dir = opts.dir ?? defaultEscalationDir()
  const out: EscalationMeta[] = []
  const from = toBound(opts.from, false)
  const to = toBound(opts.to, true)
  if (Number.isNaN(from) || Number.isNaN(to)) return out
  const fromMs = from ?? -Infinity
  const toMsV = to ?? Infinity
  let names: string[]
  try { names = await fsp.readdir(dir) } catch { return out }
  for (const name of names) {
    const p = parseEscalationFileName(name)
    if (!p) continue
    const t = Date.parse(p.ts)
    if (t < fromMs || t > toMsV) continue
    const path = join(dir, name)
    try {
      const s = await fsp.stat(path)
      if (!s.isFile()) continue
      out.push({ session: p.session, ts: p.ts, size: s.size, path })
    } catch { /* vanished */ }
  }
  return out.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.path < b.path ? -1 : 1))
}
