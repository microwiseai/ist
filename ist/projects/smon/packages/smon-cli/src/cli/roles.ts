/**
 * Session roles — auto-approve and status-notify are two separate functions.
 *
 *   approve : send the approval key ONLY when the deterministic gate matches.
 *             Anything else (NO_MATCH, DENY, unparseable) → do nothing: no
 *             escalation, no notice, no Tier B. The prompt stays on screen for
 *             whoever is looking at that pane (e.g. the owner on a manager).
 *   notify  : detect state and notify the manager; never send keys.
 *   both    : legacy watch behaviour (approve + notify).
 *
 * A daemon partitions its sessions by role and runs one SessionMonitor per
 * non-empty role group, so every session is captured by exactly one monitor
 * (no duplicate screen capture).
 *
 * The manager the daemon notifies (`-n M`) can additionally be watched with role
 * `approve` ("self-watch") — OPT-IN via `--self-watch` or config `selfWatch=true`
 * (`--no-self-watch` overrides the config) (default OFF: until the
 * scoped-rules gate lands, the worker-oriented global allow rules would apply to
 * manager sessions as-is). A session must never notify itself, so if M is also
 * listed explicitly it is moved to `approve`.
 *
 * Manager-only self-watch: `--self-watch -n M` with no other session (none given,
 * or only M) watches M alone through the same lock-guarded self-watch path.
 */
import { normalizeSessionName } from '@ist/smon-core'

export type SessionRole = 'approve' | 'notify' | 'both'

export const SESSION_ROLES: readonly SessionRole[] = ['approve', 'notify', 'both']

export function parseRole(v: unknown): SessionRole | null {
  if (v === undefined || v === null || v === '') return 'both'
  const s = String(v).trim().toLowerCase()
  return (SESSION_ROLES as readonly string[]).includes(s) ? (s as SessionRole) : null
}

/**
 * Self-watch is opt-in: only an explicit `--self-watch` (commander → true)
 * enables it. Absent (undefined) or `--no-self-watch` (false, kept for
 * compatibility) → off.
 */
export function resolveSelfWatchOption(v: unknown): boolean {
  return v === true
}

export type SelfWatchSource = 'cli' | 'config' | 'default'

/**
 * Effective self-watch: explicit `--self-watch` / `--no-self-watch` > config
 * `selfWatch` > off. `explicit` must come from commander's
 * getOptionValueSource('selfWatch') === 'cli' — the option value alone cannot
 * tell "typed --no-self-watch" from "not given" reliably. A non-boolean config
 * value is ignored (off) with a warning. Pure.
 */
export function resolveSelfWatch(input: {
  cliValue: unknown
  explicit: boolean
  configValue: unknown
}): { selfWatch: boolean; source: SelfWatchSource; warning?: string } {
  if (input.explicit && typeof input.cliValue === 'boolean') return { selfWatch: input.cliValue, source: 'cli' }
  const cfg = input.configValue
  if (cfg === true || cfg === false) return { selfWatch: cfg, source: 'config' }
  if (cfg === 'true' || cfg === 'false') return { selfWatch: cfg === 'true', source: 'config' }
  if (cfg !== undefined && cfg !== null) {
    return { selfWatch: false, source: 'default', warning: `ignoring invalid config selfWatch "${String(cfg)}" — self-watch off` }
  }
  return { selfWatch: false, source: 'default' }
}

/**
 * Whether `smon watch` may run with NO session argument: only a manager-only
 * self-watch (effective self-watch on, a notify target, role ≠ notify). Pure.
 */
export function allowsManagerOnly(input: {
  sessionCount: number
  selfWatch: boolean
  notifySession?: string
  role: SessionRole
}): boolean {
  return input.sessionCount === 0 && input.selfWatch && !!input.notifySession && input.role !== 'notify'
}

export interface RoleGroups {
  both: string[]
  approve: string[]
  notify: string[]
}

export interface RolePlan {
  /** Sessions per role (explicit CLI sessions; self-watch excluded). */
  groups: RoleGroups
  /** Wildcard patterns, all under the CLI role (dynamic detection). */
  patterns: string[]
  /** Role of the CLI-listed sessions/patterns. */
  role: SessionRole
  /** Manager session to self-watch with role `approve` (lock-guarded), if any. */
  selfWatch?: string
  /** Whether any group needs a notify target. */
  needsNotify: boolean
  /** Human-readable decisions, logged at startup. */
  notes: string[]
}

export interface PlanRolesInput {
  sessions: string[]
  patterns: string[]
  role: SessionRole
  notifySession?: string
  /** Effective self-watch (--[no-]self-watch > config selfWatch > off; see resolveSelfWatch). */
  selfWatch: boolean
}

/**
 * Pure planning: which session runs under which role.
 */
export function planRoles(input: PlanRolesInput): RolePlan {
  const notify = input.notifySession ? normalizeSessionName(input.notifySession) : undefined
  const groups: RoleGroups = { both: [], approve: [], notify: [] }
  const notes: string[] = []
  let explicitSelf = false

  // The notify target (manager) receives approval keys ONLY via an explicit
  // opt-in (--self-watch) and never under role notify — whether it was listed
  // by name or picked up by a startup wildcard expansion.
  const managerMayGetKeys = input.selfWatch && input.role !== 'notify'

  for (const raw of input.sessions) {
    const s = normalizeSessionName(raw)
    if (notify && s === notify) {
      if (!managerMayGetKeys) {
        if (!notes.some((n) => n.startsWith(`${s}: is the notify target`))) {
          notes.push(
            input.role === 'notify'
              ? `${s}: is the notify target → not watched (role notify sends no keys, and a session never notifies itself)`
              : `${s}: is the notify target → not watched (self-watch is off; opt in with --self-watch or 'smon config set selfWatch true')`,
          )
        }
        continue
      }
      explicitSelf = true
      if (!groups.approve.includes(s)) groups.approve.push(s)
      if (input.role !== 'approve') {
        notes.push(`${s}: listed and is the notify target → role approve (--self-watch; a session never notifies itself)`)
      }
      continue
    }
    const g = groups[input.role]
    if (!g.includes(s)) g.push(s)
  }

  const patterns = input.patterns.filter((p) => p.includes('*'))
  const workerGroupsNonEmpty =
    groups.both.length + groups.notify.length > 0 ||
    (input.role !== 'approve' && patterns.length > 0)

  // Manager-only self-watch (a manager with no workers yet): `--self-watch -n M`
  // with no other session / pattern — none given, or only M itself. M is watched
  // through the lock-guarded self-watch path (manager guard, one daemon per
  // manager), so a worker daemon started later with --self-watch stays on standby
  // instead of double-watching M.
  const nothingElse =
    patterns.length === 0 && input.sessions.every((s) => normalizeSessionName(s) === notify)
  if (notify && managerMayGetKeys && nothingElse) {
    groups.approve = groups.approve.filter((s) => s !== notify)
    for (let i = notes.length - 1; i >= 0; i--) if (notes[i].startsWith(`${notify}: listed and is the notify target`)) notes.splice(i, 1)
    notes.push(`manager-only self-watch: ${notify} (no worker sessions in this daemon; lock-guarded, manager guard)`)
    return { groups, patterns, role: input.role, selfWatch: notify, needsNotify: false, notes }
  }

  let selfWatch: string | undefined
  if (notify && !explicitSelf) {
    if (input.role === 'notify') {
      if (input.selfWatch) notes.push(`self-watch ignored under role notify (no keys to any session): ${notify} is not watched`)
    } else if (!input.selfWatch) {
      notes.push(`self-watch off (default; opt in with --self-watch or 'smon config set selfWatch true'): ${notify} is not watched`)
    } else if (!workerGroupsNonEmpty) {
      notes.push(`self-watch skipped: no notifying sessions in this daemon`)
    } else {
      selfWatch = notify
    }
  }

  const needsNotify = groups.both.length + groups.notify.length > 0 || (input.role !== 'approve' && patterns.length > 0)
  return { groups, patterns, role: input.role, selfWatch, needsNotify, notes }
}

/**
 * Wrap a dynamic pattern expander so it can never yield the notify target
 * (a wildcard like `smon-mgr*` would otherwise pick up the manager itself and
 * make it notify itself).
 */
export function excludeSession(
  expand: (pattern: string) => string[],
  excluded: string | undefined,
): (pattern: string) => string[] {
  if (!excluded) return expand
  const ex = normalizeSessionName(excluded)
  return (p: string) => expand(p).filter((s) => normalizeSessionName(s) !== ex)
}
