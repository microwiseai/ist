/**
 * Who may change which passbook entries (passbook-design §5).
 *
 * | writer                          | scopes                    | remove                         |
 * |---------------------------------|---------------------------|--------------------------------|
 * | owner terminal                  | every scope               | any entry                      |
 * | tda-manager session M           | crew:M, session:M         | own-scope entries not by owner |
 * | worker (tda-worker, qa-*, …)    | none                      | none                           |
 * | unclassifiable ist session      | none (fail-closed)        | none                           |
 *
 * A manager that omits the scope writes crew:M. The owner must name a scope.
 * Pure module (caller classification comes from callerGuard).
 */
import { classifyCaller, type CallerInfo } from '../cli/callerGuard.js'
import { formatScope, type PassEntry, type PassScope, type SessionIdentity } from './model.js'

export type PassWriter = { kind: 'owner' } | { kind: 'manager'; name: string }

const MANAGER_PROFILE_RE = /^tda-manager($|[-_])/i
const WORKER_PROFILE_RE = /^(tda-worker($|[-_])|qa-)/i

export function passWriterFromCaller(info: CallerInfo): { writer: PassWriter | null; reason: string; worker: boolean } {
  const v = classifyCaller(info)
  const profile = typeof info.profile === 'string' ? info.profile.trim() : ''
  const hasManager = typeof info.manager === 'string' && info.manager.trim() !== ''
  if (!v.allow) return { writer: null, reason: v.reason, worker: WORKER_PROFILE_RE.test(profile) || hasManager }
  if (info.sessionName && MANAGER_PROFILE_RE.test(profile)) {
    return { writer: { kind: 'manager', name: info.sessionName }, reason: v.reason, worker: false }
  }
  return { writer: { kind: 'owner' }, reason: v.reason, worker: false }
}

export function writerLabel(w: PassWriter): string {
  return w.kind === 'manager' ? w.name : 'owner'
}

/** Scope used when none is given: crew:M for a manager; null ⇒ the owner must name one. */
export function defaultScope(w: PassWriter): PassScope | null {
  return w.kind === 'manager' ? { kind: 'crew', manager: w.name } : null
}

export type Check = { ok: true } | { ok: false; reason: string }

/**
 * May `w` write an entry with scope `s`? `identityOf` resolves a session's
 * manager, so a manager naming one of its own workers is pointed to crew:M.
 */
export function checkScopeWrite(w: PassWriter, s: PassScope, identityOf: (name: string) => SessionIdentity): Check {
  if (w.kind === 'owner') return { ok: true }
  const M = w.name
  if (s.kind === 'crew' && s.manager === M) return { ok: true }
  if (s.kind === 'session' && s.glob === M) return { ok: true }
  const text = formatScope(s)
  if (s.kind === 'session' && !s.glob.includes('*') && identityOf(s.glob).manager === M) {
    return { ok: false, reason: `'${text}' is one of your crew — use crew:${M} (a manager writes crew:${M} or session:${M})` }
  }
  if (s.kind === 'fleet' || s.kind === 'profile') {
    return { ok: false, reason: `'${text}' is owner-terminal only (a manager writes crew:${M} or session:${M})` }
  }
  return { ok: false, reason: `'${text}' reaches sessions outside ${M} and its crew (a manager writes crew:${M} or session:${M})` }
}

export function checkRemove(w: PassWriter, e: PassEntry, identityOf: (name: string) => SessionIdentity): Check {
  if (w.kind === 'owner') return { ok: true }
  if (e.by === 'owner') return { ok: false, reason: `${e.id} was written by the owner — only the owner terminal may remove it` }
  const s = checkScopeWrite(w, e.scope, identityOf)
  return s.ok ? s : { ok: false, reason: `${e.id}: ${s.reason}` }
}
