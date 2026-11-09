/**
 * Escalation gate for key / approve / approve-key (design: docs/design/key-gate.md §2–§3).
 *
 * smon publishes what it escalated in its live files (~/.ist/smon/live/<pid>.json, contract v1,
 * smon-core liveState.ts). When the target session waits on an escalated dialog, only smon itself
 * and the approvers (istate global key `approval-approvers`) may press keys there:
 *
 *   verdict 'uncertain' → approvers, when the on-screen command signature equals the escalation sig
 *   verdict 'deny'      → humans only; an approver only with a matching, unexpired, unused
 *                         stableAllow entry (session + sig [+ cwd]); the entry is consumed (usedAt)
 *   no fresh live file  → (smon down) a command dialog is answered only by smon / approvers
 *   live unreadable     → same as no fresh live file (fail-closed)
 *   approvers key missing or malformed → no approvers (only smon passes); no built-in default
 *
 * This is a guard against mistakes plus an audit trail, NOT a security boundary: every session
 * runs as the same Unix user on the same tmux server (raw `tmux send-keys` is always possible).
 *
 * Everything that touches the system (files, /proc, tmux, istate) is injected.
 */

import { TARGET_SIG_RE } from './dialogParse.js'

/** Exit code: the escalation gate refused (documented in --help) */
export const EXIT_GATE_DENIED = 10

/** smon-core LIVE_STALE_AFTER_MS */
export const LIVE_STALE_AFTER_MS = 30_000

// ── smon live files ────────────────────────────────────────────────────────

export interface LiveEscalation {
  at?: number
  reason?: string
  id?: string | null
  verdict?: 'deny' | 'uncertain'
  rule?: string | null
  target?: string | null
  sig?: string | null
  cwd?: string | null
}

export interface LiveSession {
  session: string
  role?: string
  state?: string
  waitingStatus?: string | null
  escalation?: LiveEscalation | null
}

export interface LiveRead {
  /** fresh: ≥1 fresh file and none unreadable; none: no fresh file; unreadable: a live pid's file is broken */
  status: 'fresh' | 'none' | 'unreadable'
  sessions: LiveSession[]
  detail?: string
}

export interface LiveIo {
  /** File names in the live dir ([] when the dir does not exist) */
  list(): string[]
  /** File content (throws when unreadable) */
  read(name: string): string
  isAlive(pid: number): boolean
  now: number
}

/** Merge every fresh live file (a session may appear in several files / roles). */
export function readLive(io: LiveIo): LiveRead {
  let names: string[]
  try {
    names = io.list().filter((n) => /^\d+\.json$/.test(n))
  } catch (e) {
    return { status: 'unreadable', sessions: [], detail: `live dir: ${e instanceof Error ? e.message : String(e)}` }
  }
  const sessions: LiveSession[] = []
  let fresh = 0
  for (const name of names) {
    const pid = Number(name.slice(0, -5))
    if (!io.isAlive(pid)) continue // stale: dead daemon
    let f: { schemaVersion?: unknown; lastUpdated?: unknown; sessions?: unknown }
    try {
      f = JSON.parse(io.read(name))
    } catch {
      return { status: 'unreadable', sessions: [], detail: `${name}: not JSON` }
    }
    if (f?.schemaVersion !== 1 || typeof f.lastUpdated !== 'number' || !Array.isArray(f.sessions)) {
      return { status: 'unreadable', sessions: [], detail: `${name}: not a v1 live file` }
    }
    if (io.now - f.lastUpdated > LIVE_STALE_AFTER_MS) continue
    fresh++
    for (const s of f.sessions as LiveSession[]) if (s && typeof s.session === 'string') sessions.push(s)
  }
  return fresh ? { status: 'fresh', sessions } : { status: 'none', sessions: [] }
}

/** Session names a target may be listed under (IST name and tmux name, 'ist--' prefix stripped). */
export function sessionAliases(session: { name: string; tmuxSession: string }): Set<string> {
  const a = new Set([session.name, session.tmuxSession])
  for (const n of [...a]) if (n.startsWith('ist--')) a.add(n.slice(5))
  return a
}

/** Escalations smon currently holds for the target (waiting + escalated). */
export function escalationsFor(live: LiveRead, aliases: Set<string>): LiveEscalation[] {
  return live.sessions
    .filter((s) => aliases.has(s.session) && s.state === 'waiting' && s.waitingStatus === 'escalated' && s.escalation)
    .map((s) => s.escalation!)
}

// ── approvers (istate global durable key approval-approvers) ───────────────

export const APPROVERS_KEY = 'approval-approvers'

export interface StableAllow {
  package?: string
  session: string
  sig: string
  cwd?: string
  expiresAt: number
  addedBy?: string
  usedAt?: number
}

export interface ApprovalConfig {
  approvers: string[]
  stableAllow: StableAllow[]
}

/** Validate the key's value; null when the shape is wrong (→ no approvers, fail-closed). */
export function parseApprovalConfig(raw: unknown): ApprovalConfig | null {
  const v = raw as { approvers?: unknown; stableAllow?: unknown }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  if (!Array.isArray(v.approvers) || !v.approvers.every((a) => typeof a === 'string' && a !== '')) return null
  const sa = v.stableAllow ?? []
  if (!Array.isArray(sa)) return null
  for (const e of sa as Record<string, unknown>[]) {
    if (!e || typeof e !== 'object') return null
    if (typeof e.session !== 'string' || e.session === '') return null
    if (typeof e.sig !== 'string' || !TARGET_SIG_RE.test(e.sig)) return null
    if (typeof e.expiresAt !== 'number') return null
    if (e.cwd !== undefined && typeof e.cwd !== 'string') return null
    if (e.usedAt !== undefined && e.usedAt !== null && typeof e.usedAt !== 'number') return null
  }
  return { approvers: v.approvers as string[], stableAllow: sa as StableAllow[] }
}

/** Same entry (for consumption after a re-read): session + sig + expiresAt + addedBy. */
export function sameEntry(a: StableAllow, b: StableAllow): boolean {
  return a.session === b.session && a.sig === b.sig && a.expiresAt === b.expiresAt && a.addedBy === b.addedBy
}

// ── caller identity ─────────────────────────────────────────────────────────

export interface Identity {
  kind: 'smon' | 'session' | 'unknown'
  /** tmux session of the pane the caller runs in (kind 'session') */
  session: string | null
  src: 'smon-process' | 'pane' | null
  /** $TMUX_PANE's session when it differs from the pane ancestry (log only) */
  paneEnvMismatch?: string
}

export interface IdentityIo {
  ppidOf(pid: number): number | null
  cmdline(pid: number): string[] | null
  /** pane_pid → session_name over all tmux panes (empty when tmux is unreachable) */
  panes(): Map<number, string>
  /** session of $TMUX_PANE, or null */
  envPaneSession(): string | null
}

export const MAX_ANCESTORS = 30
/** The smon daemon: node …/@ist/smon-cli/… (installed) or …/smon/packages/smon-cli/… (dev) */
const SMON_RE = /(?:^|[/\\])(?:@ist[/\\]smon-cli|smon[/\\]packages[/\\]smon-cli)[/\\]/

export const isSmonProcess = (args: string[]): boolean => args.some((a) => SMON_RE.test(a))

/**
 * Walk up from the parent: the nearest ancestor that is the smon daemon → smon; the nearest
 * ancestor that is a tmux pane's process → that pane's session. Env and flags are not used
 * (they are trivially set by anyone); $TMUX_PANE is only compared for the log.
 */
export function resolveIdentity(ppid: number, io: IdentityIo): Identity {
  let panes: Map<number, string>
  try { panes = io.panes() } catch { panes = new Map() }
  let pid: number | null = ppid
  let id: Identity = { kind: 'unknown', session: null, src: null }
  for (let i = 0; i < MAX_ANCESTORS && pid != null && pid > 1; i++) {
    const args = io.cmdline(pid)
    if (args && isSmonProcess(args)) { id = { kind: 'smon', session: null, src: 'smon-process' }; break }
    const s = panes.get(pid)
    if (s !== undefined) { id = { kind: 'session', session: s, src: 'pane' }; break }
    pid = io.ppidOf(pid)
  }
  let env: string | null = null
  try { env = io.envPaneSession() } catch { env = null }
  if (env !== null && id.kind === 'session' && env !== id.session) id.paneEnvMismatch = env
  return id
}

/** Is the identity one of the approvers (names compared with and without the 'ist--' prefix)? */
export function isApprover(id: Identity, approvers: string[]): boolean {
  if (id.kind !== 'session' || id.session === null) return false
  const s = id.session
  const short = s.startsWith('ist--') ? s.slice(5) : s
  return approvers.some((a) => a === s || a === short || `ist--${a}` === s)
}

// ── decision ────────────────────────────────────────────────────────────────

export interface GateInput {
  command: 'key' | 'approve' | 'approve-key'
  live: LiveRead
  escalations: LiveEscalation[]
  /** Kind of dialog on the start screen: 'command' when a command frame is visible */
  dialogKind: 'command' | 'other' | 'none'
  /** targetSig of the on-screen command (null: no command frame, or only its tail is visible) */
  screenSig: string | null
  identity: Identity
  /** null when the key is missing / unreadable / malformed */
  config: ApprovalConfig | null
  aliases: Set<string>
  hasExpectCommand: boolean
  /** Only Escape keys (reject / close): never gated */
  rejectOnly: boolean
  now: number
}

export type GateDecision =
  | { allow: true; gate: 'off' | 'not-escalated' | 'smon' | 'approver' | 'stable-allow'; consume?: StableAllow; escalationId?: string | null; verdict?: string }
  | { allow: false; reason: string; messages: string[]; escalationId?: string | null; verdict?: string }

const who = (id: Identity) => (id.kind === 'smon' ? 'smon' : id.session ?? 'unknown caller')

export function decideGate(g: GateInput): GateDecision {
  if (g.rejectOnly) return { allow: true, gate: 'off' }
  const approvers = g.config?.approvers ?? []
  const approver = isApprover(g.identity, approvers)
  const listNote = g.config ? `approvers: ${approvers.join(', ') || '(none)'}` : `approvers: none (istate global '${APPROVERS_KEY}' missing or malformed)`

  // smon down / unreadable: a command dialog is answered only by smon / approvers
  if (g.live.status !== 'fresh') {
    if (g.dialogKind !== 'command') return { allow: true, gate: 'off' }
    if (g.identity.kind === 'smon') return { allow: true, gate: 'smon' }
    const state = g.live.status === 'none' ? 'no fresh smon live state (smon not running?)' : `smon live state unreadable (${g.live.detail ?? '?'})`
    if (!approver) {
      return { allow: false, reason: 'gate-no-live', messages: [`Refused: ${state}; a command dialog may then be answered only by smon or an approver (${listNote}); caller: ${who(g.identity)}`] }
    }
    if (g.command !== 'key') return deprecatedRefusal(g.command)
    if (!g.hasExpectCommand) return needExpectCommand()
    return { allow: true, gate: 'approver' }
  }

  if (g.escalations.length === 0) return { allow: true, gate: 'not-escalated' }

  // Prefer the escalation whose sig matches the screen; a 'deny' among the matches wins
  const matching = g.screenSig ? g.escalations.filter((e) => e.sig === g.screenSig) : []
  const esc = matching.find((e) => e.verdict === 'deny') ?? matching[0] ?? g.escalations[0]
  const meta = { escalationId: esc.id ?? null, verdict: esc.verdict ?? 'uncertain' }
  const head = `Refused: session is waiting on a dialog smon escalated (${esc.verdict ?? 'uncertain'}${esc.rule ? `, ${esc.rule}` : ''})`

  // the deprecated commands carry no --expect-command: never on an escalated dialog (not even smon)
  if (g.command !== 'key') return { ...deprecatedRefusal(g.command), ...meta }
  if (g.identity.kind === 'smon') return { allow: true, gate: 'smon', ...meta }
  if (!approver) {
    return { allow: false, reason: 'gate-not-approver', ...meta, messages: [`${head}; only smon or an approver may answer it (${listNote}); caller: ${who(g.identity)}`, '  Read the escalation and leave it to the approver (cancel = reject is allowed)'] }
  }
  if (!g.hasExpectCommand) return { ...needExpectCommand(), ...meta }
  if (matching.length === 0) {
    const why = g.screenSig === null ? 'the full command is not visible on screen (no command frame, or its top scrolled off)' : `the on-screen command (${g.screenSig}) is not the escalated one (${esc.sig ?? 'no sig'})`
    return { allow: false, reason: 'gate-sig-mismatch', ...meta, messages: [`${head}; ${why}; no keys sent`, '  smon state may lag a few seconds: read the screen again and retry'] }
  }
  if (esc.verdict !== 'deny') return { allow: true, gate: 'approver', ...meta }

  // deny: humans only, unless a stableAllow entry matches exactly
  const entry = (g.config?.stableAllow ?? []).find((e) =>
    g.aliases.has(e.session) &&
    e.sig === g.screenSig &&
    (e.cwd === undefined || (esc.cwd != null && esc.cwd === e.cwd)) &&
    e.expiresAt > g.now &&
    (e.usedAt === undefined || e.usedAt === null))
  if (!entry) {
    return { allow: false, reason: 'gate-deny-human-only', ...meta, messages: [`${head}; a 'deny' dialog is for a human, and no unused, unexpired stableAllow entry matches (session + ${g.screenSig}); no keys sent`] }
  }
  return { allow: true, gate: 'stable-allow', consume: entry, ...meta }
}

function deprecatedRefusal(cmd: string): { allow: false; reason: string; messages: string[] } {
  return { allow: false, reason: 'gate-deprecated-command', messages: [`Refused: \`imessenger ${cmd}\` cannot answer an escalated dialog; use \`imessenger key <session> <keys> --expect-command "<command text>"\``] }
}

function needExpectCommand(): { allow: false; reason: string; messages: string[] } {
  return { allow: false, reason: 'gate-needs-expect-command', messages: ['Refused: an escalated dialog needs --expect-command "<part of the command>" so the approval names what it approves; no keys sent'] }
}
