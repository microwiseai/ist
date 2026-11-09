/**
 * promptCaptureWiring — resolve whether `smon watch` captures question screens
 * and build the per-session enrichment (cliType / profile / request).
 *
 * Kept free of @ist/smon-core runtime imports so watch.ts wiring tests that mock
 * smon-core stay unaffected. The capture itself lives in smon-core
 * (PromptCapturer on the monitor's waiting path — CLI-agnostic).
 *
 * Config is read ONCE at daemon start: after `smon config set
 * promptCapture.enabled …`, restart the daemon for it to take effect.
 */

import { promises as fsp, readFileSync, existsSync } from 'fs'
import { execFile } from 'child_process'
import { join } from 'path'
import { homedir } from 'os'
import type { SmonConfig } from './config.js'

/**
 * Parse a config value for promptCapture.enabled: booleans and the strings
 * 'true'/'false' (any case, trimmed). Anything else → undefined + warning.
 */
export function parseEnabledValue(v: unknown, warn?: (m: string) => void): boolean | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v === 'boolean') return v
  if (typeof v === 'string') {
    const t = v.trim().toLowerCase()
    if (t === 'true') return true
    if (t === 'false') return false
  }
  warn?.(`⚠️  config promptCapture.enabled has invalid value ${JSON.stringify(v)} — expected true|false; using default (on)`)
  return undefined
}

/**
 * Precedence: CLI (--prompt-capture → true / --no-prompt-capture → false)
 * > config promptCapture.enabled > default true.
 * Commander leaves the option undefined when neither flag is passed.
 */
export function resolvePromptCaptureEnabled(
  cliFlag: unknown,
  config: SmonConfig,
  warn?: (m: string) => void
): boolean {
  if (cliFlag === false) return false
  if (cliFlag === true) return true
  const pc: unknown = (config as any)?.promptCapture
  if (pc !== undefined && (pc === null || typeof pc !== 'object')) {
    warn?.(`⚠️  config promptCapture must be an object like {"enabled": true}; got ${JSON.stringify(pc)} — using default (on)`)
    return true
  }
  return parseEnabledValue((pc as any)?.enabled, warn) ?? true
}

/** config promptCapture.rawTail (default false). Invalid values warn → false. */
export function resolvePromptCaptureRawTail(config: SmonConfig, warn?: (m: string) => void): boolean {
  const v: unknown = (config as any)?.promptCapture?.rawTail
  if (v === undefined || v === null) return false
  if (typeof v === 'boolean') return v
  if (typeof v === 'string' && ['true', 'false'].includes(v.trim().toLowerCase())) return v.trim().toLowerCase() === 'true'
  warn?.(`⚠️  config promptCapture.rawTail has invalid value ${JSON.stringify(v)} — expected true|false; using false`)
  return false
}

/**
 * Warn when ~/.ist/smon/config.json exists but is not valid JSON (loadSmonConfig
 * silently falls back to {} in that case). Returns the warning or null.
 */
export function checkConfigFile(file = join(homedir(), '.ist', 'smon', 'config.json')): string | null {
  try {
    if (!existsSync(file)) return null
    JSON.parse(readFileSync(file, 'utf-8'))
    return null
  } catch (e) {
    return `⚠️  ${file} is not valid JSON (${(e as Error).message}) — all config values ignored, defaults used`
  }
}

/** Optional storage override (tests / ad-hoc runs); default ~/.ist/smon/prompts. */
export function promptCaptureDirOverride(): string | undefined {
  const d = process.env.SMON_PROMPTS_DIR
  return d && d.trim() ? d.trim() : undefined
}

const SNIFF_CLI_TYPES = ['claude', 'codex', 'gemini', 'agy', 'copilot', 'aider', 'cursor']

function execFileText(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { encoding: 'utf-8', timeout: 3000 }, (err, out) => resolve(err ? null : String(out)))
    } catch {
      resolve(null)
    }
  })
}

export interface SessionMeta {
  cliType?: string
  profile?: string
}

/**
 * Async session metadata: ~/.ist/sessions/<name>.json, and — when it names no
 * cliType — an async tmux/pstree sniff. No synchronous I/O. Never throws.
 */
export async function readSessionMetaAsync(session: string): Promise<SessionMeta> {
  const out: SessionMeta = {}
  try {
    const meta = JSON.parse(await fsp.readFile(join(homedir(), '.ist', 'sessions', `${session}.json`), 'utf-8'))
    if (typeof meta?.cliType === 'string' && meta.cliType.trim()) out.cliType = meta.cliType.trim()
    if (typeof meta?.profile === 'string' && meta.profile.trim()) out.profile = meta.profile.trim()
  } catch {
    /* no meta */
  }
  if (!out.cliType) {
    const tmuxName = session.startsWith('ist--') ? session : `ist--${session}`
    const pid = (await execFileText('tmux', ['display-message', '-p', '-t', `=${tmuxName}:`, '#{pane_pid}']))?.trim()
    if (pid && /^\d+$/.test(pid)) {
      const tree = await execFileText('pstree', ['-p', pid])
      if (tree) out.cliType = SNIFF_CLI_TYPES.find((c) => new RegExp(`\\b${c}\\b`, 'i').test(tree))
    }
  }
  return out
}

export interface PromptEnrichDeps {
  /** Async per-session metadata (cliType/profile). Default readSessionMetaAsync. */
  resolveMeta?: (session: string) => Promise<SessionMeta>
  /** Pure (CPU-only) request parse, e.g. resolveAuditRequest. */
  resolveRequest?: (screen: string, cliType?: string) => { type: string; target?: string }
  /** Metadata cache TTL (ms). Default 60s. */
  ttlMs?: number
  now?: () => number
}

/**
 * Build the async enrich callback for PromptCapturer (run by core off the
 * approver path). Session metadata is cached per session for `ttlMs`; each
 * resolver failure only drops its field.
 */
export function buildPromptEnricher(deps: PromptEnrichDeps = {}) {
  const ttl = deps.ttlMs ?? 60_000
  const now = deps.now ?? (() => Date.now())
  const resolveMeta = deps.resolveMeta ?? readSessionMetaAsync
  const cache = new Map<string, { at: number; meta: Promise<SessionMeta> }>()
  return async (session: string, screen: string) => {
    let hit = cache.get(session)
    if (!hit || now() - hit.at >= ttl) {
      hit = { at: now(), meta: resolveMeta(session).catch(() => ({})) }
      cache.set(session, hit)
      if (cache.size > 1000) cache.delete(cache.keys().next().value as string)
    }
    const meta = await hit.meta
    let requestType: string | undefined
    let target: string | undefined
    if (deps.resolveRequest) {
      try {
        const r = deps.resolveRequest(screen, meta.cliType)
        if (r && r.type && r.type !== 'unknown') requestType = r.type
        target = r?.target
      } catch { /* ignore */ }
    }
    return { cliType: meta.cliType, profile: meta.profile, requestType, target }
  }
}
