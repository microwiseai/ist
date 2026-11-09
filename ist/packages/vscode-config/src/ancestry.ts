import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'

/**
 * serve-web data-dir discovery from the process ancestry.
 *
 * A serve-web terminal's env carries no data dir (no VSCODE_AGENT_FOLDER; askpass
 * points at the CLI's server *install* `~/.vscode/cli/serve-web/<commit>`). The dir
 * only appears on ancestor command lines (measured by win-tabtitle-webcheck-poc):
 *
 *   shell
 *   └─ node … bootstrap-fork --type=ptyHost --logsPath <dir>/data/logs/<ts>
 *      └─ node … server-main.js … --server-data-dir <dir> …
 *         └─ code-server(.cmd) … / code-tunnel serve-web … --server-data-dir <dir>
 */

/** Max ancestors inspected (isesh → shell → ptyHost → server-main is ~4). */
export const MAX_ANCESTRY_DEPTH = 12
/** Upper bound for the whole ancestry read. */
export const DEFAULT_ANCESTRY_TIMEOUT_MS = 1500

/** Value of `--flag <v>` / `--flag=<v>` / quoted forms in a single command line. */
function argValue(cmdline: string, flag: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${flag}(?:=|\\s+)(?:"([^"]*)"|'([^']*)'|(\\S+))`)
  const m = re.exec(cmdline)
  if (!m) return undefined
  const v = m[1] ?? m[2] ?? m[3]
  return v && v.length > 0 ? v : undefined
}

/** `<dir>/data/logs/<ts>` → `<dir>` (either separator); undefined if the shape differs. */
export function dataDirFromLogsPath(logsPath: string): string | undefined {
  const m = /^(.*?)[\\/]data[\\/]logs(?:[\\/][^\\/]*)?[\\/]?$/.exec(logsPath)
  return m && m[1] ? m[1] : undefined
}

/**
 * Pure: pick the serve-web server data dir from ancestor command lines (nearest
 * first). `--server-data-dir` wins; else `--logsPath` of the ptyHost is reversed.
 */
export function findServerDataDir(cmdlines: readonly string[]): string | undefined {
  for (const c of cmdlines) {
    const v = argValue(c, '--server-data-dir')
    if (v) return v
  }
  for (const c of cmdlines) {
    const v = argValue(c, '--logsPath')
    const dir = v ? dataDirFromLogsPath(v) : undefined
    if (dir) return dir
  }
  return undefined
}

/**
 * Cheap pre-check (no process spawn): some extensions leak a server-side path such
 * as `<dir>/data/User/workspaceStorage/…` into the terminal env (e.g. Python's
 * PYTHONSTARTUP). The first `<dir>/data/{User,Machine,logs}` found gives `<dir>`.
 * Skips VS Code's own install paths (`…/cli/serve-web/<commit>/…`).
 */
export function findServerDataDirInEnv(env: NodeJS.ProcessEnv): string | undefined {
  const re = /([A-Za-z]:[\\/][^;"\r\n]*?|\/[^:;"\r\n]*?)[\\/]data[\\/](?:User|Machine|logs)(?=[\\/;:]|$)/
  for (const [k, v] of Object.entries(env)) {
    if (!v || k === 'PATH' || k === 'Path') continue
    const m = re.exec(v)
    if (m && m[1] && !/[\\/]cli[\\/]serve-web[\\/]/i.test(m[1])) return m[1]
  }
  return undefined
}

export interface AncestryOptions {
  platform?: NodeJS.Platform
  /** Process to start from (its parent is inspected first). Default `process.pid`. */
  pid?: number
  timeoutMs?: number
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        resolve(err ? '' : String(stdout))
      })
    } catch {
      resolve('')
    }
  })
}

/** Linux: /proc/<pid>/stat (ppid) + /proc/<pid>/cmdline (NUL-separated). */
async function linuxAncestry(pid: number): Promise<string[]> {
  const out: string[] = []
  let cur = pid
  for (let i = 0; i < MAX_ANCESTRY_DEPTH; i++) {
    let stat: string
    try {
      stat = await readFile(`/proc/${cur}/stat`, 'utf8')
    } catch {
      break
    }
    const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
    if (!Number.isInteger(ppid) || ppid <= 1) break
    try {
      const raw = await readFile(`/proc/${ppid}/cmdline`, 'utf8')
      out.push(
        raw
          .split('\0')
          .filter(Boolean)
          .map((a) => (/\s/.test(a) ? `"${a}"` : a))
          .join(' '),
      )
    } catch {
      break
    }
    cur = ppid
  }
  return out
}

/** macOS: `ps -o ppid=,command= -p <pid>` per hop. */
async function macAncestry(pid: number, timeoutMs: number): Promise<string[]> {
  const out: string[] = []
  const deadline = Date.now() + timeoutMs
  let cur = pid
  for (let i = 0; i < MAX_ANCESTRY_DEPTH; i++) {
    const left = deadline - Date.now()
    if (left <= 0) break
    const self = (await run('ps', ['-o', 'ppid=', '-p', String(cur)], left)).trim()
    const ppid = Number(self)
    if (!Number.isInteger(ppid) || ppid <= 1) break
    const cmd = (await run('ps', ['-o', 'command=', '-p', String(ppid)], Math.max(1, deadline - Date.now()))).trim()
    if (!cmd) break
    out.push(cmd)
    cur = ppid
  }
  return out
}

/**
 * Windows: ONE PowerShell process, ONE Win32_Process CIM query (all processes,
 * three properties), parent chain walked in memory; prints each ancestor's
 * CommandLine, nearest first. No wmic (removed on recent Windows). Measured via
 * WSL interop: ~3.5 s vs ~6.5 s for one query per hop (PowerShell startup ≈ 2.3 s
 * of that under interop); native Windows is faster but still ~1 s class.
 */
export function windowsAncestryScript(pid: number): string {
  return (
    `$all=@{};` +
    `foreach($p in (Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CommandLine)){$all[[int]$p.ProcessId]=$p};` +
    `$id=${pid};` +
    `if($all.ContainsKey($id)){$id=[int]$all[$id].ParentProcessId}else{$id=0};` +
    `for($i=0;$i -lt ${MAX_ANCESTRY_DEPTH} -and $all.ContainsKey($id);$i++){` +
    `$p=$all[$id];[Console]::Out.WriteLine([string]$p.CommandLine);$id=[int]$p.ParentProcessId}`
  )
}

async function windowsAncestry(pid: number, timeoutMs: number): Promise<string[]> {
  const out = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', windowsAncestryScript(pid)],
    timeoutMs,
  )
  return out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
}

/**
 * Command lines of this process's ancestors, nearest first. Best effort: any
 * failure or timeout yields what was collected so far (possibly `[]`). Never throws.
 */
export async function readProcessAncestry(opts: AncestryOptions = {}): Promise<string[]> {
  const platform = opts.platform ?? process.platform
  const pid = opts.pid ?? process.pid
  const timeoutMs = opts.timeoutMs ?? DEFAULT_ANCESTRY_TIMEOUT_MS
  const work = (async () => {
    try {
      if (platform === 'linux') return await linuxAncestry(pid)
      if (platform === 'darwin') return await macAncestry(pid, timeoutMs)
      if (platform === 'win32') return await windowsAncestry(pid, timeoutMs)
    } catch {
      /* fall through */
    }
    return []
  })()
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<string[]>((resolve) => {
    timer = setTimeout(() => resolve([]), timeoutMs + 100)
    timer.unref?.()
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
