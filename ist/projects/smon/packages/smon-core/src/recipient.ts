/**
 * Escalation recipient resolver (passbook design §3.2-4, P3 smon-core):
 * an escalation for session S goes to manager(S); with no usable manager it
 * goes to the owner.
 *
 *   manager(S) = `~/.ist/state/sessions/<S>.json` `.manager` (non-empty, safe name)
 *
 * "No usable manager" (→ owner, with the reason recorded):
 *   - no-manager   : no manager key (managers / standalone sessions)
 *   - self         : manager(S) == S (a misconfigured self-loop)
 *   - manager-down : an `isAlive` check was given and says the manager is not running
 *
 * The owner target is configuration (`owner`, e.g. the owner's terminal
 * session); `null` means "no session to type into" — the caller keeps the
 * prompt on screen and records it (ledger / escalations) instead.
 */
import { existsSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { normalizeSessionName } from './sessionName.js'

export type Recipient =
  | { kind: 'manager'; target: string }
  | { kind: 'owner'; target: string | null; why: 'no-manager' | 'self' | 'manager-down' }

export interface RecipientDeps {
  /** manager(S) lookup; undefined/null/'' = none. */
  managerOf: (session: string) => string | null | undefined
  /** Owner's session to notify, or null (record only). */
  owner?: string | null
  /** Optional liveness check for the manager session. */
  isAlive?: (session: string) => boolean
}

const SAFE_NAME = /^[A-Za-z0-9._-]+$/

/** Pure resolution: manager ?? owner. Never throws. */
export function resolveEscalationRecipient(session: string, deps: RecipientDeps): Recipient {
  const owner = deps.owner ? normalizeSessionName(deps.owner) || null : null
  const self = normalizeSessionName(session)
  let raw: string | null | undefined
  try { raw = deps.managerOf(self) } catch { raw = undefined }
  const m = typeof raw === 'string' ? normalizeSessionName(raw) : ''
  if (!m || !SAFE_NAME.test(m)) return { kind: 'owner', target: owner, why: 'no-manager' }
  if (m === self) return { kind: 'owner', target: owner, why: 'self' }
  if (deps.isAlive) {
    let alive = true
    try { alive = deps.isAlive(m) } catch { alive = true } // unknown liveness → still the manager
    if (!alive) return { kind: 'owner', target: owner, why: 'manager-down' }
  }
  return { kind: 'manager', target: m }
}

/** manager(S) from isesh session state. Never throws. */
export function readManagerOf(session: string, home: string = homedir()): string | undefined {
  const s = normalizeSessionName(session)
  if (!SAFE_NAME.test(s)) return undefined
  try {
    const p = join(home, '.ist', 'state', 'sessions', `${s}.json`)
    if (!existsSync(p)) return undefined
    const j = JSON.parse(readFileSync(p, 'utf-8'))
    const m = j && typeof j === 'object' ? (j as Record<string, unknown>).manager : undefined
    return typeof m === 'string' && m.trim() ? m.trim() : undefined
  } catch {
    return undefined
  }
}

export interface RecipientResolverOptions {
  home?: string
  owner?: string | null
  isAlive?: (session: string) => boolean
  /** Override the manager lookup (tests). Default readManagerOf(…, home). */
  managerOf?: (session: string) => string | null | undefined
  /** Cache TTL for manager(S) (design §3.2-2: 30 s, picks up reassignment). */
  ttlMs?: number
  now?: () => number
}

/** Cached resolver: manager(S) is re-read after `ttlMs`; liveness is checked every call. */
export function createRecipientResolver(opts: RecipientResolverOptions = {}): (session: string) => Recipient {
  const ttl = opts.ttlMs ?? 30_000
  const now = opts.now ?? Date.now
  const lookup = opts.managerOf ?? ((s: string) => readManagerOf(s, opts.home))
  const cache = new Map<string, { at: number; m: string | null | undefined }>()
  const cachedManagerOf = (s: string) => {
    const hit = cache.get(s)
    const t = now()
    if (hit && t - hit.at < ttl) return hit.m
    let m: string | null | undefined
    try { m = lookup(s) } catch { m = undefined }
    cache.set(s, { at: t, m })
    return m
  }
  return (session: string) =>
    resolveEscalationRecipient(session, { managerOf: cachedManagerOf, owner: opts.owner ?? null, isAlive: opts.isAlive })
}

/** Ledger / log label of a recipient: the manager name, or 'owner'. Pure. */
export function recipientLabel(r: Recipient): string {
  return r.kind === 'manager' ? r.target : 'owner'
}
