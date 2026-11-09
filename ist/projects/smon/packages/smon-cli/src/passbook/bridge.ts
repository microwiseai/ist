/**
 * Interim bridge: the current watch gate (smon-approval AutoApproveRules) only
 * takes a flat list of regexes for every session. Until the gate reads the
 * passbook itself (design §9 P3/P4), `fleet` + `pass` entries are fed to it as
 * regexes so migrated / newly added fleet entries keep working:
 *
 *   re:R                → R
 *   cmd:a [b]           → ^a( b)?(\s|$)        (no wrapper stripping — narrower than cmd:)
 *   script:/p (no hash) → ^(?:(?:ba)?sh\s+)?/p(\s|$)
 *   script:/p#sha       → skipped (a regex cannot check the hash — fail-closed)
 *   url:/domain:        → skipped (fetch URLs only, incl. domain:*; never a command regex)
 *   tool:websearch      → skipped (web search requests only; never a command regex)
 *
 * Scoped entries and hold/block are NOT applied by this bridge (narrower = safe).
 */
import { homedir } from 'os'
import { loadPassbook } from './store.js'
import type { PassEntry } from './model.js'

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')

export function entryToGateRegex(e: PassEntry): string | null {
  if (e.effect !== 'pass' || e.scope.kind !== 'fleet') return null
  const m = e.match
  if ('re' in m) return m.re
  if ('cmd' in m) return `^${esc(m.cmd)}(\\s|$)`
  // url/domain judge fetch URLs only — never a command regex.
  if ('url' in m || 'domain' in m) return null
  // tool: judges web search requests only — never a command regex.
  if ('tool' in m) return null
  if (m.sha256) return null
  return `^(?:(?:ba)?sh\\s+)?${esc(m.script)}(\\s|$)`
}

export function passbookGateRegexes(home: string = homedir()): string[] {
  const f = loadPassbook(home)
  if (f.error) return []
  const out: string[] = []
  for (const e of f.entries) {
    const r = entryToGateRegex(e)
    if (r !== null && !out.includes(r)) out.push(r)
  }
  return out
}
