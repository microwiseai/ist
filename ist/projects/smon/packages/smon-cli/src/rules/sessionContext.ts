/**
 * Session context resolution for scoped rules (design §2).
 *
 *   manager(S) = ~/.ist/state/sessions/<S>.json .manager   (non-empty string)
 *   profile(S) = ~/.ist/sessions/<S>.json        .profile   (non-empty string)
 *
 * Unreadable / corrupt / missing ⇒ value absent ⇒ selectors needing it do not
 * apply (fewer applicable rules = fail-closed). The watch `-n` target is NEVER
 * used as a fallback manager (D4).
 */
import { existsSync, readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { normalizeSessionName } from '@ist/smon-core'
import type { SessionContext } from './selector.js'

const SAFE = /^[A-Za-z0-9._-]+$/

function readJsonObject(path: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(path)) return undefined
    const v = JSON.parse(readFileSync(path, 'utf-8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function nonEmpty(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

/** Canonical session name — THE smon-core normalizer (ist--/logsession- prefix, =…: tmux targets). */
export function normalizeName(name: string): string {
  return normalizeSessionName(name)
}

export function resolveSessionContext(name: string, home: string = homedir()): SessionContext {
  const n = normalizeName(name)
  if (!SAFE.test(n)) return { name: n }
  const state = readJsonObject(join(home, '.ist', 'state', 'sessions', `${n}.json`))
  const meta = readJsonObject(join(home, '.ist', 'sessions', `${n}.json`))
  const ctx: SessionContext = { name: n }
  const manager = nonEmpty(state?.manager)
  const profile = nonEmpty(meta?.profile)
  if (manager) ctx.manager = normalizeName(manager)
  if (profile) ctx.profile = profile
  return ctx
}

/**
 * Cached resolver: values refresh after `ttlMs` (the watch rule-reload period),
 * so a manager reassignment is picked up without restarting the daemon.
 */
export function createSessionContextResolver(opts: { home?: string; ttlMs?: number; now?: () => number } = {}) {
  const ttl = opts.ttlMs ?? 15_000
  const now = opts.now ?? Date.now
  const cache = new Map<string, { at: number; ctx: SessionContext }>()
  return (name: string): SessionContext => {
    const key = normalizeName(name)
    const hit = cache.get(key)
    if (hit && now() - hit.at < ttl) return hit.ctx
    const ctx = resolveSessionContext(key, opts.home)
    cache.set(key, { at: now(), ctx })
    return ctx
  }
}

/**
 * Sessions that currently have a manager key (i.e. workers / sub-managers).
 * Used to warn when a `session=<glob>` would also hit workers (§1.2).
 */
export function listSessionsWithManager(home: string = homedir()): SessionContext[] {
  const dir = join(home, '.ist', 'state', 'sessions')
  let files: string[] = []
  try { files = readdirSync(dir).filter((f) => f.endsWith('.json')) } catch { return [] }
  const out: SessionContext[] = []
  for (const f of files) {
    const ctx = resolveSessionContext(f.slice(0, -5), home)
    if (ctx.manager) out.push(ctx)
  }
  return out
}
