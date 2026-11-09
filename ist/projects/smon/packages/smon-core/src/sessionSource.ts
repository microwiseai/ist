/**
 * Session source — which sessions a SessionMonitor watches (passbook design
 * §3.2-1, P3 smon-core). Replaces "the list given at start-up" with a live
 * enumeration, so sessions started / stopped after the daemon started are
 * picked up / dropped without a restart.
 *
 * Live ist session = a running tmux session `ist--<name>`, plus any session
 * registered in `~/.ist/sessions/<name>.json` whose recorded `tmux_session` is
 * currently running (registry entries with a dead tmux are NOT live).
 *
 * Excluded:
 *   - approval-bot sessions (`sbot-*-approver`)
 *   - sessions whose isesh state (`~/.ist/state/sessions/<name>.json`) carries
 *     `smon.gatekeeper` = off | false | "false" | "0"
 *   - anything the caller's `exclude` predicate rejects
 *
 * `list()` resolves `null` when the enumeration itself failed (tmux error):
 * "unknown" is NOT "no sessions", so a consumer must not drop everything on a
 * transient tmux failure. Never throws / rejects.
 */
import { execFile } from 'child_process'
import { existsSync, readFileSync, readdirSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { normalizeSessionName } from './sessionName.js'

export interface SessionSource {
  /** Current live session names (canonical, no `ist--`), or null = enumeration failed. */
  list(): Promise<string[] | null>
}

export interface RegisteredSession {
  name: string
  /** tmux session name recorded by the registry (e.g. `ist--name`). */
  tmuxSession?: string
  profile?: string
}

export interface IstSessionSourceOptions {
  /** Home dir for the registry / state files (default os.homedir()). */
  home?: string
  /** All tmux session names (raw, e.g. `ist--x`), or null on failure. Default: `tmux list-sessions -F '#S'`. */
  listTmux?: () => Promise<string[] | null>
  /** Registry entries (`~/.ist/sessions/*.json`). Default reads the directory. */
  readRegistry?: () => RegisteredSession[]
  /** Raw `smon.gatekeeper` marker value of a session (undefined = not set). Default reads isesh state. */
  readGatekeeperMarker?: (session: string) => unknown
  /** Extra exclusion (e.g. the daemon's own notify target). */
  exclude?: (session: string) => boolean
}

export const GATEKEEPER_MARKER_KEY = 'smon.gatekeeper'
const SAFE_NAME = /^[A-Za-z0-9._-]+$/
const APPROVER_RE = /^sbot-.+-approver$/

/** Approval-bot session (`sbot-<watched>-approver`)? Pure. */
export function isApproverSession(name: string): boolean {
  return APPROVER_RE.test(normalizeSessionName(name))
}

/** `smon.gatekeeper` marker value that opts a session out. Pure. */
export function isGatekeeperOff(value: unknown): boolean {
  if (value === false || value === 0) return true
  if (typeof value !== 'string') return false
  const v = value.trim().toLowerCase()
  return v === 'off' || v === 'false' || v === '0' || v === 'no'
}

function readJsonObject(path: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(path)) return undefined
    const v = JSON.parse(readFileSync(path, 'utf-8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

/** `tmux list-sessions -F '#S'` → names, null on error. Never rejects. */
export function listTmuxSessions(timeoutMs = 5000): Promise<string[] | null> {
  return new Promise((resolve) => {
    try {
      execFile('tmux', ['list-sessions', '-F', '#S'], { encoding: 'utf-8', timeout: timeoutMs }, (err, stdout) => {
        if (err) {
          // "no server running" = genuinely zero sessions, not a failure.
          const msg = `${(err as any)?.stderr ?? ''} ${err.message ?? ''}`
          resolve(/no server running|error connecting to/i.test(msg) ? [] : null)
          return
        }
        resolve(String(stdout).split('\n').map((s) => s.trim()).filter(Boolean))
      })
    } catch {
      resolve(null)
    }
  })
}

/** Registry entries from `<home>/.ist/sessions/*.json`. Never throws. */
export function readSessionRegistry(home: string = homedir()): RegisteredSession[] {
  const dir = join(home, '.ist', 'sessions')
  let files: string[] = []
  try { files = readdirSync(dir).filter((f) => f.endsWith('.json')) } catch { return [] }
  const out: RegisteredSession[] = []
  for (const f of files) {
    const name = f.slice(0, -5)
    if (!SAFE_NAME.test(name)) continue
    const j = readJsonObject(join(dir, f))
    out.push({ name, tmuxSession: str(j?.tmux_session), profile: str(j?.profile) })
  }
  return out
}

/** Raw `smon.gatekeeper` value from `<home>/.ist/state/sessions/<s>.json`. Never throws. */
export function readGatekeeperMarker(session: string, home: string = homedir()): unknown {
  if (!SAFE_NAME.test(session)) return undefined
  return readJsonObject(join(home, '.ist', 'state', 'sessions', `${session}.json`))?.[GATEKEEPER_MARKER_KEY]
}

/**
 * Pure core of the enumeration: tmux names + registry → live, filtered,
 * sorted, de-duplicated canonical names.
 */
export function liveIstSessions(
  tmuxNames: string[],
  registry: RegisteredSession[],
  isExcluded: (name: string) => boolean = () => false
): string[] {
  const running = new Set(tmuxNames.map((s) => s.trim()).filter(Boolean))
  const names = new Set<string>()
  for (const t of running) {
    if (t.startsWith('ist--') && t.length > 5) names.add(t.slice(5))
  }
  for (const r of registry) {
    const tmux = r.tmuxSession ?? `ist--${r.name}`
    if (running.has(tmux)) names.add(normalizeSessionName(r.name))
  }
  return [...names]
    .filter((n) => SAFE_NAME.test(n) && !isApproverSession(n))
    .filter((n) => {
      // An exclusion that cannot be evaluated keeps the session: an opt-out
      // must be readable to apply (coverage beats a silent gap).
      try { return !isExcluded(n) } catch { return true }
    })
    .sort()
}

/** The default source: every live ist session (managers included). */
export function createIstSessionSource(opts: IstSessionSourceOptions = {}): SessionSource {
  const home = opts.home ?? homedir()
  const listTmux = opts.listTmux ?? (() => listTmuxSessions())
  const readRegistry = opts.readRegistry ?? (() => readSessionRegistry(home))
  const readMarker = opts.readGatekeeperMarker ?? ((s: string) => readGatekeeperMarker(s, home))
  const exclude = opts.exclude
  return {
    async list() {
      try {
        const tmux = await listTmux()
        if (tmux === null) return null
        let registry: RegisteredSession[] = []
        try { registry = readRegistry() } catch { registry = [] }
        return liveIstSessions(tmux, registry, (n) => {
          if (exclude?.(n)) return true
          let marker: unknown
          try { marker = readMarker(n) } catch { marker = undefined }
          return isGatekeeperOff(marker)
        })
      } catch {
        return null
      }
    },
  }
}

/** A fixed list as a source (tests / explicit `-s a,b`). */
export function staticSessionSource(names: string[]): SessionSource {
  const list = [...names]
  return { list: async () => [...list] }
}
