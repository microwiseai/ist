/**
 * Who may write which selector (design §2 "CLI 쓰기 권한").
 *
 * | selector                                  | manager (caller M) | owner terminal |
 * |-------------------------------------------|--------------------|----------------|
 * | workers-of=M                              | ✅ (default)        | ✅              |
 * | session=M (own exact name)                | ✅                  | ✅              |
 * | workers-of=<other>, session=<other|glob>  | ❌                  | ✅              |
 * | profile=<p>                               | ❌                  | ✅              |
 * | all                                       | ❌                  | ✅              |
 *
 * Workers never get here: callerGuard rejects them before (exit 1).
 * Pure module.
 */
import { classifyCaller, type CallerInfo } from '../cli/callerGuard.js'
import { formatSelector, selectorApplies, type Selector, type SessionContext } from './selector.js'

export type Writer = { kind: 'owner' } | { kind: 'manager'; name: string }

const MANAGER_PROFILE_RE = /^tda-manager($|[-_])/i

/** null ⇒ caller may not modify rules at all (callerGuard verdict). */
export function writerFromCaller(info: CallerInfo): { writer: Writer | null; reason: string } {
  const v = classifyCaller(info)
  if (!v.allow) return { writer: null, reason: v.reason }
  const profile = typeof info.profile === 'string' ? info.profile.trim() : ''
  if (info.sessionName && MANAGER_PROFILE_RE.test(profile)) {
    return { writer: { kind: 'manager', name: info.sessionName }, reason: v.reason }
  }
  return { writer: { kind: 'owner' }, reason: v.reason }
}

/** Selector used when --for is omitted; null ⇒ --for is required (owner terminal). */
export function defaultSelector(w: Writer): Selector | null {
  return w.kind === 'manager' ? { kind: 'workers-of', manager: w.name } : null
}

export function writerLabel(w: Writer): string {
  return w.kind === 'manager' ? w.name : 'owner'
}

export function checkSelectorWrite(w: Writer, sel: Selector): { ok: true } | { ok: false; reason: string } {
  if (w.kind === 'owner') return { ok: true }
  const M = w.name
  if (sel.kind === 'workers-of' && sel.manager === M) return { ok: true }
  if (sel.kind === 'session' && sel.name === M) return { ok: true }
  const s = formatSelector(sel)
  if (sel.kind === 'all' || sel.kind === 'profile') {
    return { ok: false, reason: `'${s}' is owner-terminal only (a manager may write workers-of=${M} or session=${M})` }
  }
  return { ok: false, reason: `'${s}' targets sessions other than ${M} or its workers (a manager may write workers-of=${M} or session=${M})` }
}

/**
 * A `session=<glob>` that currently matches sessions with a manager key (= workers)
 * needs explicit --yes (§1.2: `session=smon-mgr*` also hits `smon-mgr-bashhdr`).
 */
export function globHitsWorkers(sel: Selector, sessionsWithManager: SessionContext[]): string[] {
  if (sel.kind !== 'session' || !sel.name.includes('*')) return []
  return sessionsWithManager.filter((c) => selectorApplies(sel, c)).map((c) => c.name)
}
