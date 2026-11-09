/**
 * Notify-only policy — decides, per session, whether smon may send ANY keys to
 * it. A notify-only session only produces manager notices (no approve / reject
 * / rich response / inbox delivery).
 *
 * Sources, highest precedence first:
 *   1. CLI      — `smon watch … --notify-only` (or `--strategy notify-only`):
 *                 every session THIS daemon watches. The flag can only turn
 *                 notify-only ON.
 *   2. marker   — session state key `smon.notifyOnly` (set with
 *                 `isesh state set smon.notifyOnly true --session <s>`). Honored
 *                 by EVERY watch daemon for that session, so another manager's
 *                 watch can never send it keys. `false` explicitly opts out of
 *                 the config default.
 *   3. config   — `notifyOnly` in ~/.ist/smon/config.json (watched sessions).
 *   4. default  — off.
 *
 * Session names are normalized first (normalizeSessionName: 'ist--x',
 * '=ist--x:', 'logsession-x' → 'x') for the marker lookup AND the watch check,
 * so no alias of a pane can bypass its marker (QA HIGH-1/MED-2).
 *
 * Marker read failures FAIL CLOSED (QA MED-3): when the session's state file
 * EXISTS but is corrupt/unreadable or holds an invalid smon.notifyOnly value,
 * the session is treated as notify-only and the failure is logged once. A
 * missing file or missing key means "no marker" (normal fallback).
 */
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { normalizeSessionName } from '@ist/smon-core'

export const NOTIFY_ONLY_MARKER_KEY = 'smon.notifyOnly'

export type NotifyOnlySource = 'cli' | 'marker' | 'marker-error' | 'config' | 'default'

export interface MarkerRead {
  value: boolean | undefined
  error?: string
}

/** Session names are file names under ~/.ist/state/sessions — refuse traversal. */
const SAFE_SESSION = /^[A-Za-z0-9._-]+$/

function parseBool(v: unknown): boolean | undefined | 'invalid' {
  if (v === undefined || v === null) return undefined
  if (v === true || v === 'true') return true
  if (v === false || v === 'false') return false
  return 'invalid'
}

/**
 * Read the `smon.notifyOnly` marker from the session's isesh state file
 * (`~/.ist/state/sessions/<session>.json`, flat key as written by
 * `isesh state set`). Missing file/key → undefined (no error). Never throws.
 */
export function readNotifyOnlyMarker(rawSession: string, home: string = homedir()): MarkerRead {
  const session = normalizeSessionName(rawSession)
  if (!SAFE_SESSION.test(session) || session.includes('..')) return { value: undefined }
  const path = join(home, '.ist', 'state', 'sessions', `${session}.json`)
  try {
    if (!existsSync(path)) return { value: undefined }
    const obj = JSON.parse(readFileSync(path, 'utf8'))
    const raw = obj?.[NOTIFY_ONLY_MARKER_KEY] ?? obj?.smon?.notifyOnly
    const v = parseBool(raw)
    if (v === 'invalid') return { value: undefined, error: `invalid ${NOTIFY_ONLY_MARKER_KEY} value ${JSON.stringify(raw)}` }
    return { value: v }
  } catch (err) {
    return { value: undefined, error: err instanceof Error ? err.message : String(err) }
  }
}

/** Parse the config.json `notifyOnly` value (boolean or 'true'/'false'). */
export function parseNotifyOnlyConfig(v: unknown): boolean | undefined {
  const p = parseBool(v)
  return p === 'invalid' ? undefined : p
}

export interface NotifyOnlyPolicyOptions {
  /** `--notify-only` given (applies to watched sessions only). */
  cliFlag?: boolean
  /** config.json `notifyOnly` (applies to watched sessions only). */
  configValue?: unknown
  /** Whether this daemon watches `session` (CLI/config scope). */
  isWatched: (session: string) => boolean
  readMarker?: (session: string) => MarkerRead
  log?: (msg: string) => void
  /** Marker cache TTL (the policy is consulted every poll). Default 3000ms. */
  cacheMs?: number
  now?: () => number
}

export interface NotifyOnlyDecision {
  notifyOnly: boolean
  source: NotifyOnlySource
}

export interface NotifyOnlyPolicy {
  /** Cached marker (cacheMs) — per-poll decisions. */
  isNotifyOnly: (session: string) => boolean
  /** Uncached marker read — right before a keystroke / inbox delivery (QA LOW-4). */
  isNotifyOnlyFresh: (session: string) => boolean
  explain: (session: string, fresh?: boolean) => NotifyOnlyDecision
}

export function createNotifyOnlyPolicy(opts: NotifyOnlyPolicyOptions): NotifyOnlyPolicy {
  const readMarker = opts.readMarker ?? ((s: string) => readNotifyOnlyMarker(s))
  const log = opts.log ?? (() => {})
  const cacheMs = opts.cacheMs ?? 3000
  const now = opts.now ?? Date.now
  const cliFlag = opts.cliFlag === true
  const configValue = parseNotifyOnlyConfig(opts.configValue)

  const cache = new Map<string, { at: number; read: MarkerRead }>()
  const loggedErrors = new Map<string, string>()
  const lastState = new Map<string, string>()

  function marker(session: string, fresh = false): MarkerRead {
    const hit = cache.get(session)
    const t = now()
    if (!fresh && hit && t - hit.at < cacheMs) return hit.read
    let read: MarkerRead
    try {
      read = readMarker(session)
    } catch (err) {
      read = { value: undefined, error: err instanceof Error ? err.message : String(err) }
    }
    cache.set(session, { at: t, read })
    if (read.error) {
      if (loggedErrors.get(session) !== read.error) {
        loggedErrors.set(session, read.error)
        log(`[NOTIFY-ONLY] ${session}: marker file present but unreadable/invalid (${read.error}) — FAILING CLOSED: treated as notify-only until fixed`)
      }
    } else {
      loggedErrors.delete(session)
    }
    return read
  }

  function explain(rawSession: string, fresh = false): NotifyOnlyDecision {
    const session = normalizeSessionName(rawSession)
    const watched = opts.isWatched(session)
    if (watched && cliFlag) return { notifyOnly: true, source: 'cli' }
    const m = marker(session, fresh)
    if (m.error) return { notifyOnly: true, source: 'marker-error' }
    if (m.value !== undefined) return { notifyOnly: m.value, source: 'marker' }
    if (watched && configValue !== undefined) return { notifyOnly: configValue, source: 'config' }
    return { notifyOnly: false, source: 'default' }
  }

  function decide(rawSession: string, fresh: boolean): boolean {
    const session = normalizeSessionName(rawSession)
    const d = explain(session, fresh)
    const key = `${d.notifyOnly}:${d.source}`
    const prev = lastState.get(session)
    if (prev !== key && (d.notifyOnly || prev !== undefined)) {
      log(`[NOTIFY-ONLY] ${session}: ${d.notifyOnly ? 'ON' : 'OFF'} (source: ${d.source})`)
    }
    lastState.set(session, key)
    return d.notifyOnly
  }

  return {
    isNotifyOnly: (s: string) => decide(s, false),
    isNotifyOnlyFresh: (s: string) => decide(s, true),
    explain,
  }
}

/**
 * THE wildcard → RegExp builder for session patterns (`*` = any run; every
 * other char literal). Shared by watch's expandPattern and createWatchMatcher so
 * the sessions a daemon watches and the ones its --notify-only applies to can
 * never disagree (QA LOW-6: 'w.r*' used to expand to 'wxr1' but not match it).
 */
export function wildcardToRegExp(pattern: string): RegExp {
  return new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
}

/** Session-name matcher for a daemon's watch list (supports `*` wildcards). */
export function createWatchMatcher(sessions: string[], patterns: string[] = []): (s: string) => boolean {
  const exact = new Set(sessions.map(normalizeSessionName))
  const regexes = patterns
    .flatMap((p) => p.split(',').map((x) => x.trim()))
    .filter((p) => p.includes('*'))
    .map((p) => wildcardToRegExp(normalizeSessionName(p)))
  return (raw: string) => {
    const s = normalizeSessionName(raw)
    return exact.has(s) || regexes.some((r) => r.test(s))
  }
}
