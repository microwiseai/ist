/**
 * H2 prep (smon Windows port): "which supervisor session is process <pid> running in?"
 *
 * tmux answers this with $TMUX / the pane pid; on ConPTY a process only has its parent chain. The
 * supervisor knows each session's pty root pid (SessionMeta.pid) and host pid (list rows ≥0.5.4
 * carry `hostPid`). Every process started inside a session descends from its pty root, whose parent
 * is the host. So: walk `pid`'s parent chain and return the first session whose pid / hostPid is on
 * it.
 *
 *   - Parent chain: one process-table snapshot. win32 = PowerShell `Get-CimInstance Win32_Process`
 *     (ProcessId, ParentProcessId, CreationDate) — Node has no ppid API there; Linux/dev = /proc.
 *   - PID reuse (win32 ParentProcessId is never cleared when the parent exits): an "ancestor" created
 *     AFTER its child is a different process that reused the number → the chain stops there.
 *   - A broken chain (an ancestor exited: e.g. a detached grandchild whose launcher ended) → null.
 *   - Fail-closed and never throws: no daemon, no table, timeout → null.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { PipeClient } from './pipe-client.js'
import { defaultPipePath } from './protocol.js'

export interface ProcRow {
  pid: number
  ppid: number
  /** Creation time on a per-platform monotonic scale (win32: unix ms; Linux: boot ticks). Only compared. */
  created?: number
}
export type ProcessTable = Map<number, ProcRow>

/** What findSessionForPid matches against (SessionMeta rows: `pid` = pty root, `hostPid` ≥0.5.4). */
export interface SessionPids {
  name: string
  pid?: number
  hostPid?: number
}

export interface FindSessionForPidOptions {
  /** Control pipe. Default IST_SUPERVISOR_PIPE, else the platform default. */
  pipePath?: string
  /** Use these sessions instead of asking the daemon (tests, or a caller that already listed). */
  sessions?: readonly SessionPids[]
  /** Use this snapshot instead of reading one (batch lookups: read once, ask many). */
  processTable?: ProcessTable
  /** Bound for each of: daemon list, process-table read. Default 5000 ms. */
  timeoutMs?: number
  /** Max parent hops. Default 64. */
  maxDepth?: number
}

const PS_SCRIPT =
  "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | " +
  "ForEach-Object { $c = 0; if ($_.CreationDate) { $c = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }; " +
  "'{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $c }"

/** Parse "pid ppid created" lines (the PowerShell output). Bad lines are skipped. */
export function parseProcessLines(text: string): ProcessTable {
  const t: ProcessTable = new Map()
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)(?:\s+(\d+))?\s*$/.exec(line)
    if (!m) continue
    const pid = Number(m[1])
    const created = m[3] !== undefined && m[3] !== '0' ? Number(m[3]) : undefined
    t.set(pid, { pid, ppid: Number(m[2]), created })
  }
  return t
}

function readProcLinux(): ProcessTable | null {
  let names: string[]
  try {
    names = fs.readdirSync('/proc')
  } catch {
    return null
  }
  const t: ProcessTable = new Map()
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue
    try {
      const stat = fs.readFileSync(`/proc/${n}/stat`, 'utf8')
      // comm (field 2) may contain spaces/parens → split after the LAST ')'.
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      // rest[0] = state (field 3), rest[1] = ppid (4), rest[19] = starttime (22)
      t.set(Number(n), { pid: Number(n), ppid: Number(rest[1]), created: Number(rest[19]) })
    } catch {
      /* exited meanwhile */
    }
  }
  return t
}

/** One snapshot of all processes (pid → ppid, creation time). null when it cannot be read. */
export async function readProcessTable(opts: { timeoutMs?: number; platform?: NodeJS.Platform } = {}): Promise<ProcessTable | null> {
  const platform = opts.platform ?? process.platform
  if (platform !== 'win32') return readProcLinux()
  const encoded = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64')
  return await new Promise<ProcessTable | null>((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { timeout: opts.timeoutMs ?? 5000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve(null)
        const t = parseProcessLines(String(stdout))
        resolve(t.size ? t : null)
      },
    )
  })
}

/**
 * `[pid, parent, grandparent, …]` as far as the snapshot reaches. Stops at a pid not in the table,
 * pid 0, a loop, `maxDepth`, or an "ancestor" created after its child (pid reuse).
 */
export function ancestorsOf(pid: number, table: ProcessTable, maxDepth = 64): number[] {
  const chain: number[] = []
  const seen = new Set<number>()
  let cur = table.get(pid)
  if (!cur) return chain
  chain.push(pid)
  seen.add(pid)
  while (chain.length <= maxDepth) {
    const parent = table.get(cur.ppid)
    if (!parent || parent.pid === 0 || seen.has(parent.pid)) break
    if (parent.created !== undefined && cur.created !== undefined && parent.created > cur.created) break
    chain.push(parent.pid)
    seen.add(parent.pid)
    cur = parent
  }
  return chain
}

/** The first session (nearest ancestor wins) whose pty pid or host pid is on `chain`, else null. */
export function sessionForAncestry(chain: readonly number[], sessions: readonly SessionPids[]): string | null {
  const byPid = new Map<number, string>()
  for (const s of sessions) {
    if (typeof s.hostPid === 'number' && s.hostPid > 0 && !byPid.has(s.hostPid)) byPid.set(s.hostPid, s.name)
  }
  // pty root pids take precedence over host pids for the same number (cannot normally collide).
  for (const s of sessions) if (typeof s.pid === 'number' && s.pid > 0) byPid.set(s.pid, s.name)
  for (const p of chain) {
    const hit = byPid.get(p)
    if (hit !== undefined) return hit
  }
  return null
}

async function listSessions(pipePath: string, timeoutMs: number): Promise<SessionPids[] | null> {
  const c = new PipeClient({ path: pipePath })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const rows = await Promise.race([
      (async () => {
        await c.connect()
        return (await c.list()) as SessionPids[]
      })(),
      new Promise<null>((r) => (timer = setTimeout(() => r(null), timeoutMs))),
    ])
    return Array.isArray(rows) ? rows : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    try {
      c.close()
    } catch {
      /* not connected */
    }
  }
}

/**
 * Name (full supervisor/registry name, e.g. `ist--foo`) of the session `pid` runs in, or null
 * (not inside any session, chain broken, daemon not reachable, table unreadable, timeout).
 * Cost on win32: one PowerShell CIM query (~0.3–1 s) + one pipe round trip; pass `processTable`
 * to amortise the query over many lookups.
 */
export async function findSessionForPid(pid: number, opts: FindSessionForPidOptions = {}): Promise<string | null> {
  try {
    if (!Number.isInteger(pid) || pid <= 0) return null
    const timeoutMs = opts.timeoutMs ?? 5000
    const pipePath = opts.pipePath ?? (process.env.IST_SUPERVISOR_PIPE || defaultPipePath())
    const [sessions, table] = await Promise.all([
      opts.sessions ? Promise.resolve([...opts.sessions]) : listSessions(pipePath, timeoutMs),
      opts.processTable ? Promise.resolve(opts.processTable) : readProcessTable({ timeoutMs }),
    ])
    if (!sessions || sessions.length === 0 || !table) return null
    return sessionForAncestry(ancestorsOf(pid, table, opts.maxDepth ?? 64), sessions)
  } catch {
    return null
  }
}
