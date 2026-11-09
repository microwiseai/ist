/**
 * passbook store — ~/.ist/smon/passbook.json (passbook-design §2).
 *
 *   { "schemaVersion": 1, "entries": [ { id, scope, effect, match, reach?, note?, by, at, from? } ] }
 *
 * - `scope` is stored as its text form (`fleet`, `crew:smon-mgr`, …).
 * - Writes are atomic (tmp → rename). The previous file is first copied to
 *   ~/.ist/smon/backups/passbook-<ts>.json (newest BACKUP_KEEP kept).
 * - Fail-closed: corrupt JSON / not an object / unknown schemaVersion ⇒ `error`
 *   set, no entries, every write refused (we never overwrite what we could not
 *   read). Individually invalid entries are skipped for reading but written
 *   back unchanged, so an edit never silently drops them.
 */
import { randomBytes } from 'crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import {
  formatMatch,
  parseMatch,
  formatScope,
  matchEquals,
  parseScope,
  validateMatchObject,
  PASS_EFFECTS,
  type PassEffect,
  type PassEntry,
  type PassMatch,
  type PassReach,
  type PassScope,
} from './model.js'

export const PASSBOOK_SCHEMA_VERSION = 1
export const BACKUP_KEEP = 20

export interface PassbookFile {
  path: string
  /** false = file absent (empty passbook). */
  exists: boolean
  entries: PassEntry[]
  /** Raw entries that failed validation (kept verbatim on write). */
  invalid: { index: number; error: string; raw: unknown }[]
  /** Set when the file exists but cannot be used at all (writes refused). */
  error?: string
}

export function passbookPath(home: string = homedir()): string {
  return join(home, '.ist', 'smon', 'passbook.json')
}

export function backupDir(home: string = homedir()): string {
  return join(home, '.ist', 'smon', 'backups')
}

const ID_RE = /^p_[0-9a-f]{8}$/

export function newEntryId(taken: Iterable<string> = []): string {
  const used = new Set(taken)
  for (;;) {
    const id = 'p_' + randomBytes(4).toString('hex')
    if (!used.has(id)) return id
  }
}

function validateEntry(raw: unknown): { ok: true; entry: PassEntry } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'entry must be an object' }
  const o = raw as Record<string, unknown>
  if (typeof o.id !== 'string' || !ID_RE.test(o.id)) return { ok: false, error: 'missing/invalid id' }
  if (typeof o.effect !== 'string' || !(PASS_EFFECTS as readonly string[]).includes(o.effect)) {
    return { ok: false, error: `invalid effect '${String(o.effect)}'` }
  }
  if (typeof o.scope !== 'string') return { ok: false, error: 'scope must be a string' }
  const scope = parseScope(o.scope)
  if (!scope.ok) return { ok: false, error: scope.error }
  const match = validateMatchObject(o.match)
  if (!match.ok) return { ok: false, error: match.error }
  if (o.reach !== undefined && o.reach !== 'segment' && o.reach !== 'whole') return { ok: false, error: `invalid reach '${String(o.reach)}'` }
  if (typeof o.by !== 'string' || !o.by) return { ok: false, error: 'missing by' }
  if (typeof o.at !== 'string' || !o.at) return { ok: false, error: 'missing at' }
  const entry: PassEntry = { id: o.id, scope: scope.value, effect: o.effect as PassEffect, match: match.value, by: o.by, at: o.at }
  if (o.reach) entry.reach = o.reach as PassReach
  if (typeof o.note === 'string') entry.note = o.note
  if (typeof o.from === 'string' || o.from === null) entry.from = o.from as string | null
  return { ok: true, entry }
}

export function loadPassbook(home: string = homedir()): PassbookFile {
  const path = passbookPath(home)
  if (!existsSync(path)) return { path, exists: false, entries: [], invalid: [] }
  let data: unknown
  try {
    data = JSON.parse(readFileSync(path, 'utf-8'))
  } catch (e) {
    return { path, exists: true, entries: [], invalid: [], error: `unreadable passbook (${e instanceof Error ? e.message : String(e)})` }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { path, exists: true, entries: [], invalid: [], error: 'passbook is not a JSON object' }
  }
  const d = data as Record<string, unknown>
  if (d.schemaVersion !== PASSBOOK_SCHEMA_VERSION) {
    return { path, exists: true, entries: [], invalid: [], error: `unsupported schemaVersion ${String(d.schemaVersion)} (this smon reads ${PASSBOOK_SCHEMA_VERSION})` }
  }
  if (d.entries !== undefined && !Array.isArray(d.entries)) {
    return { path, exists: true, entries: [], invalid: [], error: "'entries' is not an array" }
  }
  const entries: PassEntry[] = []
  const invalid: PassbookFile['invalid'] = []
  const ids = new Set<string>()
  ;((d.entries as unknown[] | undefined) ?? []).forEach((raw, index) => {
    const v = validateEntry(raw)
    if (!v.ok) { invalid.push({ index, error: v.error, raw }); return }
    if (ids.has(v.entry.id)) { invalid.push({ index, error: `duplicate id ${v.entry.id}`, raw }); return }
    ids.add(v.entry.id)
    entries.push(v.entry)
  })
  return { path, exists: true, entries, invalid }
}

/** On-disk shape of one entry (scope as text). */
export function serializeEntry(e: PassEntry): Record<string, unknown> {
  const out: Record<string, unknown> = { id: e.id, scope: formatScope(e.scope), effect: e.effect, match: { ...e.match } }
  if (e.reach) out.reach = e.reach
  if (e.note) out.note = e.note
  out.by = e.by
  out.at = e.at
  out.from = e.from ?? null
  return out
}

function rotateBackups(dir: string): void {
  let files: string[]
  try { files = readdirSync(dir).filter((f) => /^passbook-.*\.json$/.test(f)).sort() } catch { return }
  for (const f of files.slice(0, Math.max(0, files.length - BACKUP_KEEP))) {
    try { unlinkSync(join(dir, f)) } catch { /* best effort */ }
  }
}

/**
 * Save entries (+ the invalid raw entries of `file`, verbatim). Refuses when
 * the loaded file had an `error` (fail-closed). Returns the backup path, if any.
 */
export function savePassbook(file: PassbookFile, entries: PassEntry[], home: string = homedir(), now: Date = new Date()): { backup?: string } {
  if (file.error) throw new Error(`${file.path}: ${file.error} — not modified`)
  const path = passbookPath(home)
  mkdirSync(join(home, '.ist', 'smon'), { recursive: true })
  let backup: string | undefined
  if (existsSync(path)) {
    const dir = backupDir(home)
    mkdirSync(dir, { recursive: true })
    const stamp = now.toISOString().replace(/[:.]/g, '-')
    backup = join(dir, `passbook-${stamp}.json`)
    for (let n = 1; existsSync(backup); n++) backup = join(dir, `passbook-${stamp}-${n}.json`)
    copyFileSync(path, backup)
    rotateBackups(dir)
  }
  const body = {
    schemaVersion: PASSBOOK_SCHEMA_VERSION,
    entries: [...entries.map(serializeEntry), ...file.invalid.map((i) => i.raw)],
  }
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(3).toString('hex')}`
  writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n')
  renameSync(tmp, path)
  return { backup }
}

// ─── pure edits ─────────────────────────────────────────────────────────────

export type AddOutcome =
  | { kind: 'added'; entry: PassEntry; entries: PassEntry[] }
  | { kind: 'exists'; entry: PassEntry }
  | { kind: 'conflict'; entry: PassEntry }

/**
 * Add unless the same scope + match is already stored: same effect ⇒ exists,
 * other effect ⇒ conflict (remove it first — one scope/match has one effect).
 */
export function addEntry(
  entries: PassEntry[],
  input: { scope: PassScope; effect: PassEffect; match: PassMatch; reach?: PassReach; note?: string; by: string; now?: Date; from?: string | null },
): AddOutcome {
  const same = entries.filter((e) => formatScope(e.scope) === formatScope(input.scope) && matchEquals(e.match, input.match))
  const dup = same.find((e) => e.effect === input.effect)
  if (dup) return { kind: 'exists', entry: dup }
  if (same.length > 0) return { kind: 'conflict', entry: same[0] }
  const entry: PassEntry = {
    id: newEntryId(entries.map((e) => e.id)),
    scope: input.scope,
    effect: input.effect,
    match: input.match,
    by: input.by,
    at: (input.now ?? new Date()).toISOString(),
    from: input.from ?? null,
  }
  if (input.reach && input.reach !== 'segment') entry.reach = input.reach
  if (input.note) entry.note = input.note
  return { kind: 'added', entry, entries: [...entries, entry] }
}

/** Find by id, else by exact match text (`re:…` / `cmd:…` / `script:…` / `url:…` / `domain:…`). */
export function findEntries(entries: PassEntry[], target: string): PassEntry[] {
  const byId = entries.filter((e) => e.id === target)
  if (byId.length > 0) return byId
  // Normalize the text the same way `add` stored it (url: → URL.href, domain: lowercased).
  const parsed = parseMatch(target)
  const text = parsed.ok ? formatMatch(parsed.value) : target
  return entries.filter((e) => formatMatch(e.match) === text || formatMatch(e.match) === target)
}
