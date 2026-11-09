/**
 * Session context (workspace / scratchpad) for the Approver's Tier D write-target
 * judgement — CLI-neutral.
 *
 *   workspace  = the session's isesh workspace, via `isesh show <session>` (JSON:
 *                name/profile/workspace). Works for any CLI (claude, codex, …).
 *   scratchpad = smon-approval's own resolver (sessionContext.ts: tmux pane pid →
 *                Claude session record → /tmp/claude-<uid>/<slug>/<id>/scratchpad).
 *                Sessions without one (non-Claude CLIs) simply have none.
 *   realpath   = from smon-approval (required by the gate's scratchpad exception).
 *
 * Every lookup is cached per session (failures too) so the approver hot path
 * does not fork on every poll. Any doubt → field omitted (gate stays strict).
 * Older @ist/smon-approval builds without the resolver API → workspace only.
 */
import { execFileSync } from 'child_process'
import { posix } from 'path'
import * as approval from '@ist/smon-approval'

export interface SessionContextLike {
  workspace?: string
  scratchpad?: string
  realpath?: (p: string) => string | null
}
type Resolver = (session: string) => SessionContextLike | undefined

/**
 * Optional smon-approval export, read defensively: an older build (e.g. the
 * pinned 0.5.0) lacks it, and a strict module mock throws on unknown keys.
 */
function optionalExport<T>(name: string): T | undefined {
  try {
    const v = (approval as Record<string, unknown>)[name]
    return typeof v === 'function' ? (v as T) : undefined
  } catch {
    return undefined
  }
}

const api = {
  get createSessionContextResolver() {
    return optionalExport<(deps?: object, ttlMs?: number) => Resolver>('createSessionContextResolver')
  },
  get nearestRealpath() {
    return optionalExport<(p: string) => string | null>('nearestRealpath')
  },
}

/** `isesh show <session>` → workspace (absolute) or undefined. */
export function iseshWorkspace(
  session: string,
  run: (cmd: string, args: string[]) => string = (cmd, args) =>
    execFileSync(cmd, args, { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }),
): string | undefined {
  try {
    const name = session.replace(/^=?ist--/, '').replace(/:.*$/, '')
    const j = JSON.parse(run('isesh', ['show', name]))
    const ws = j && typeof j.workspace === 'string' ? j.workspace.trim() : ''
    return ws.startsWith('/') ? posix.normalize(ws).replace(/\/+$/, '') || '/' : undefined
  } catch {
    return undefined
  }
}

export function createCliNeutralSessionContextResolver(
  deps: {
    workspaceOf?: (session: string) => string | undefined
    scratchpadResolver?: Resolver | null
    realpath?: ((p: string) => string | null) | null
    ttlMs?: number
    now?: () => number
  } = {},
): Resolver {
  const ttl = deps.ttlMs ?? 60_000
  const now = deps.now ?? Date.now
  const workspaceOf = deps.workspaceOf ?? ((s: string) => iseshWorkspace(s))
  const scratch: Resolver | null =
    deps.scratchpadResolver !== undefined
      ? deps.scratchpadResolver
      : typeof api.createSessionContextResolver === 'function'
        ? api.createSessionContextResolver({}, ttl)
        : null
  const realpath =
    deps.realpath !== undefined
      ? deps.realpath
      : typeof api.nearestRealpath === 'function'
        ? (p: string) => api.nearestRealpath!(p)
        : null
  const cache = new Map<string, { at: number; v: SessionContextLike | undefined }>()
  return (session) => {
    const c = cache.get(session)
    if (c && now() - c.at < ttl) return c.v
    let v: SessionContextLike | undefined
    try {
      let sc: SessionContextLike | undefined
      try { sc = scratch?.(session) } catch { sc = undefined }
      const workspace = workspaceOf(session) ?? sc?.workspace
      const scratchpad = sc?.scratchpad
      const rp = sc?.realpath ?? realpath ?? undefined
      v = workspace || scratchpad
        ? { ...(workspace ? { workspace } : {}), ...(scratchpad ? { scratchpad } : {}), ...(rp ? { realpath: rp } : {}) }
        : undefined
    } catch {
      v = undefined
    }
    cache.set(session, { at: now(), v })
    return v
  }
}
