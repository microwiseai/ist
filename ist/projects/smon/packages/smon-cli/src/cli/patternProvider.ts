/**
 * patternProvider — de-Claude provider wiring (milestone 1)
 *
 * smon watches a fleet of sessions that may run different AI CLIs (claude,
 * codex, copilot, agy, gemini, cursor). Detection must dispatch to the CLI-specific pattern
 * provider for each session instead of a single hard-coded Claude provider.
 *
 * This module:
 *   1. Resolves a session's cliType (S1)      → getSessionCliType()
 *   2. Builds an adapter-backed provider (S2) → createPatternProvider()
 *   3. Registers one provider per cliType     → registerProvidersForSessions()
 *
 * Detection then dispatches via sbot's per-cliType registry (see
 * @ist/sbot registerPatternProvider / getPatternProviderFor). Unknown cliType
 * or a failed adapter load falls back to sbot's built-in (Claude-oriented)
 * patterns — the fallback stays isolated to the "no adapter" path (S3).
 */

import { execSync } from 'child_process'
import { readFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import {
  AdapterRegistry,
  toLegacyCompatProvider,
  type IAICliAdapter,
  type IExtendedPatternProvider,
  type ApprovalKeyMap,
} from '@ist/adapters-core'
import {
  registerPatternProvider,
  getPatternProviderFor,
  IStatusPatternProvider,
} from '@ist/sbot'
import type { StallEvaluation } from '@ist/smon-core'

/**
 * Known CLI types, used for the process-tree sniffing fallback. Order matters:
 * more specific / less common CLIs first so a generic "node" ancestor doesn't
 * shadow them.
 */
const KNOWN_CLI_TYPES = ['codex', 'copilot', 'agy', 'gemini', 'cursor', 'claude'] as const

/**
 * cliType → adapter instance, retained after registration so smon can reach the
 * adapter's EXTENDED surface (extractPermissionRequest / canFire / getApprovalKeys)
 * that the legacy-compat provider deliberately does not expose. Populated by
 * createPatternProvider() and consumed by extractCanonicalRequest() /
 * getApprovalKeys() below (M2a).
 */
const cliTypeAdapters = new Map<string, IAICliAdapter>()

/** Canonical permission request extracted from a CLI-specific adapter. */
export interface CanonicalRequest {
  /** CLI-specific category, e.g. 'exec' | 'apply_patch'. */
  kind: string
  /** Normalized subject: a command line or file path (CLI-neutral). */
  target: string
}

/**
 * Resolve a session's CLI type. (S1)
 *
 * Primary source: ~/.ist/sessions/<name>.json → `.cliType`.
 * Fallback: sniff the tmux pane's process tree for a known CLI binary name
 * (generalizes the legacy claude-only pstree check in smon-core monitor.ts).
 *
 * @returns the cliType string, or undefined if it cannot be determined.
 */
export function getSessionCliType(sessionName: string): string | undefined {
  // 1. Session metadata file (authoritative when present)
  try {
    const file = join(homedir(), '.ist', 'sessions', `${sessionName}.json`)
    const meta = JSON.parse(readFileSync(file, 'utf-8'))
    if (meta && typeof meta.cliType === 'string' && meta.cliType.trim()) {
      return meta.cliType.trim()
    }
  } catch {
    /* file missing / unreadable → fall through to sniffing */
  }

  // 2. Process-tree sniffing fallback
  return sniffCliTypeFromProcessTree(sessionName)
}

/**
 * Generalized process-tree sniff. Maps a tmux pane's descendant process names
 * to a known cliType. Returns undefined if none match (→ caller keeps the
 * Claude-oriented built-in fallback).
 */
export function sniffCliTypeFromProcessTree(sessionName: string): string | undefined {
  try {
    const tmuxName = sessionName.startsWith('ist--') ? sessionName : `ist--${sessionName}`
    const pid = execSync(`tmux display-message -p -t "=${tmuxName}" '#{pane_pid}'`, {
      encoding: 'utf-8',
      timeout: 5000,
    }).trim()
    if (!pid) return undefined

    const tree = execSync(`pstree -p ${pid}`, { encoding: 'utf-8', timeout: 5000 })
    for (const cli of KNOWN_CLI_TYPES) {
      if (new RegExp(`\\b${cli}\\b`, 'i').test(tree)) return cli
    }
  } catch {
    /* tmux/pstree unavailable → undefined */
  }
  return undefined
}

/**
 * Build an sbot-compatible pattern provider for a cliType from its published
 * adapter. (S2)
 *
 * Loads `@ist/adapters-<cliType>` (side-effect registers the adapter into
 * AdapterRegistry), pulls the adapter's IStatusPatternProvider, and bridges it
 * into the legacy (@ist/core family-A) shape sbot is typed against via
 * toLegacyCompatProvider() (F-1 bridge: adds detectActivityDetail).
 *
 * @returns the bridged provider, or null on any failure (missing adapter
 *          package, unregistered type, load error). Null → caller leaves the
 *          built-in fallback in place (S3 isolation).
 */
export async function createPatternProvider(
  cliType: string
): Promise<IStatusPatternProvider | null> {
  try {
    // Side-effect import: the adapter package registers itself on load.
    // Only adapters listed as smon-cli deps will resolve (codex, copilot, agy
    // today); others reject → null → fallback.
    await import(/* @vite-ignore */ `@ist/adapters-${cliType}`)

    const adapter = AdapterRegistry.tryGet(cliType)
    if (!adapter) return null

    // Retain the adapter for the extended surface (M2a): the legacy-compat
    // provider strips extractPermissionRequest/getApprovalKeys.
    cliTypeAdapters.set(cliType, adapter)

    const provider = adapter.getStatusPatternProvider()
    // Structural bridge across the two IStatusPatternProvider families
    // (adapters-core family-B → @ist/core family-A). Runtime-compatible;
    // the cast crosses the nominal type boundary (F-1).
    return toLegacyCompatProvider(provider) as unknown as IStatusPatternProvider
  } catch {
    return null
  }
}

/**
 * Extract the CLI-neutral canonical permission request for a session's cliType
 * from its adapter's extended pattern provider. (M2a-1)
 *
 * This is what feeds the deterministic Tier D gate a matchable `target`
 * (command line / file path) for CLIs whose prompts the Claude-oriented
 * extraction in sbot cannot parse (returns type:'unknown'). Optionally gated by
 * the adapter's canFire() mis-fire guard when present.
 *
 * @returns { kind, target } or null (no adapter / no extractor / no prompt /
 *          empty target / canFire=false).
 */
export function extractCanonicalRequest(
  cliType: string,
  content: string
): CanonicalRequest | null {
  const adapter = cliTypeAdapters.get(cliType)
  if (!adapter) return null
  try {
    const ext = adapter.getStatusPatternProvider() as IExtendedPatternProvider
    if (typeof ext.extractPermissionRequest !== 'function') return null
    // Respect the adapter's own mis-fire gate when it exposes one.
    if (typeof ext.canFire === 'function' && !ext.canFire(content)) return null
    const req = ext.extractPermissionRequest(content)
    if (!req || !req.target) return null
    return { kind: req.kind, target: req.target }
  } catch {
    return null
  }
}

/**
 * Resolve the adapter's approval-key map for a session's cliType. (M2a-3 —
 * NOTE: consumers cannot yet DELIVER these keys: imessenger's approve path
 * always does text-paste + Enter and cannot express {sendEnter:false} or
 * named keys. Exposed for wiring once the messenger domain supports it.)
 */
export function getApprovalKeys(
  cliType: string,
  content: string
): ApprovalKeyMap | null {
  const adapter = cliTypeAdapters.get(cliType) as
    | (IAICliAdapter & { getApprovalKeys?: (c?: string) => ApprovalKeyMap })
    | undefined
  if (!adapter || typeof adapter.getApprovalKeys !== 'function') return null
  try {
    return adapter.getApprovalKeys(content)
  } catch {
    return null
  }
}

/**
 * tmux key NAMES (vs literal text). Codex 'yes' is a literal char ('y'), but
 * other CLIs / decisions may use named keys (Escape/Enter/arrows/…). Used to
 * decide the messenger `--named` flag when delivering an approval key.
 */
const NAMED_KEY_RE =
  /^(Enter|Escape|Tab|BTab|Space|BSpace|Up|Down|Left|Right|Home|End|PageUp|PPage|PageDown|NPage|Insert|IC|Delete|DC|F\d+|C-[\x21-\x7e]|M-[\x21-\x7e]|S-[\x21-\x7e])$/

export function isNamedKey(keys: string): boolean {
  return NAMED_KEY_RE.test(keys)
}

/** A concrete approval keystroke ready for delivery via imessenger approve-key. */
export interface ResolvedApprovalKey {
  keys: string
  sendEnter: boolean
  /** true → deliver as a tmux key name (--named); false → literal text. */
  named: boolean
}

/**
 * Resolve the 'yes' approval keystroke for a session's cliType from its adapter,
 * gated by the adapter's canFire() mis-fire guard. (M2a-3)
 *
 * @returns the normalized yes-key, or null when: no adapter for the cliType, the
 *          fire-safety gate says the screen isn't a real actionable prompt, no
 *          getApprovalKeys, or no yes key. Null → caller does NOT fire via the
 *          adapter key (falls back to the legacy path / escalates).
 */
export function resolveApprovalKey(
  cliType: string,
  screen: string
): ResolvedApprovalKey | null {
  const adapter = cliTypeAdapters.get(cliType) as
    | (IAICliAdapter & { getApprovalKeys?: (c?: string) => ApprovalKeyMap })
    | undefined
  if (!adapter) return null
  try {
    const ext = adapter.getStatusPatternProvider() as IExtendedPatternProvider
    // Fire-safety gate: never press a key unless the adapter confirms a real,
    // fully-rendered actionable prompt is on screen (prevents mis-fires).
    if (typeof ext.canFire === 'function' && !ext.canFire(screen)) return null
    if (typeof adapter.getApprovalKeys !== 'function') return null
    const yes = adapter.getApprovalKeys(screen)?.yes
    if (!yes || !yes.keys) return null
    return { keys: yes.keys, sendEnter: yes.sendEnter, named: isNamedKey(yes.keys) }
  } catch {
    return null
  }
}

/**
 * Register one pattern provider per distinct cliType among the watched
 * sessions, into sbot's per-cliType registry. (S2 wiring)
 *
 * Call this once, before creating the SessionMonitor/Approver. Idempotent per
 * cliType. Returns a small report for logging.
 */
export async function registerProvidersForSessions(sessions: string[]): Promise<{
  registered: string[]
  fallback: string[]
}> {
  const registered: string[] = []
  const fallback: string[] = []
  const done = new Set<string>()

  for (const session of sessions) {
    const cliType = getSessionCliType(session)
    if (!cliType || done.has(cliType)) continue
    done.add(cliType)

    const provider = await createPatternProvider(cliType)
    if (provider) {
      registerPatternProvider(cliType, provider)
      registered.push(cliType)
    } else {
      // No adapter available → detection uses sbot built-in fallback for this
      // cliType (Claude-oriented). Kept isolated to this path (S3).
      fallback.push(cliType)
    }
  }

  return { registered, fallback }
}

/**
 * Adapter re-check for the Layer 2 stall backstop (injected into SessionMonitor
 * as stallEvaluator). Uses the session's cliType pattern provider to classify a
 * screen; returns null when the session has no adapter-backed provider so the
 * backstop DEFERS (only adapter-backed CLIs like codex are eligible to alert).
 */
export function evaluateStallSignals(
  session: string,
  screen: string
): StallEvaluation | null {
  const provider = getPatternProviderFor(getSessionCliType(session))
  if (!provider) return null // no provider → cannot vouch → defer (backstop off)
  try {
    return classifyStall(provider, screen)
  } catch {
    return null
  }
}

/** Pure classification of a screen via a pattern provider (testable). */
export function classifyStall(
  provider: IStatusPatternProvider,
  screen: string
): StallEvaluation {
  return {
    active: provider.isThinking(screen) || provider.isToolRunning(screen),
    promptLike:
      provider.hasPermissionPrompt(screen) || provider.hasQuestionPrompt(screen),
    cleanIdle: provider.isStopped(screen),
  }
}
