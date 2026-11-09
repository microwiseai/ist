/**
 * P2 + F1 (win-lifetime-poc): start the supervisor control plane so that it (a) survives the
 * caller's Job (OpenSSH: KILL_ON_JOB_CLOSE) and (b) runs at the user's normal desktop rights
 * (Medium integrity, interactive session) so desktop AND SSH clients can both use its pipe.
 * Owner decision F1 (11/04): Medium first (scheduled task); a High-integrity fallback plane protects
 * its pipe with a current-user DACL + Medium label (supervisor side). Never an all-accounts pipe.
 *
 * Node cannot do any of this, so on win32 a PowerShell helper (C# compiled once, cached DLL) decides:
 *   - caller Medium and not in a Job → CreateProcess(DETACHED|NEW_PROCESS_GROUP|NO_WINDOW)   'plain'
 *     (already the desktop session at Medium: nothing to escape)
 *   - caller High (SSH, elevated terminal) or in a Job →
 *       1. scheduled task: Interactive logon of the current user, RunLevel Limited → session 1 /
 *          Medium. The task runs env-launch.js, which merges the caller's IST_* variables into the
 *          user's own environment, starts the entry detached and exits; the task registration is
 *          removed right after. Only IST_* variables go into the task definition (no secrets). 'task'
 *       2. CREATE_BREAKAWAY_FROM_JOB (env inherited; High)                                   'breakaway'
 *       3. breakaway refused (err 5) → WMI Win32_Process.Create, env through env-launch.js      'wmi'
 * Any helper failure → the previous Node detached spawn ('node'), so nothing regresses.
 * IST_SUPERVISOR_BREAKAWAY=0 skips the helper (Node spawn only). IST_SUPERVISOR_LAUNCH=task|breakaway|wmi
 * forces that path (diagnostics).
 */
import { spawn as nodeSpawn, execFile } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export type LaunchMethod = 'plain' | 'task' | 'breakaway' | 'wmi' | 'node'

export interface LaunchDeps {
  platform?: NodeJS.Platform
  /** Runs the PowerShell helper; resolves its stdout. */
  runHelper?: (script: string, env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<string>
  /** The Node fallback spawn. */
  nodeSpawn?: (exe: string, args: string[], env: NodeJS.ProcessEnv) => void
  log?: (line: string) => void
}

const ENV_LAUNCH_JS = fileURLToPath(new URL('./env-launch.js', import.meta.url))
/** Bump when the C# below changes (new cache file). */
const HELPER_VERSION = 2
/** Windows command-line limit is 32767 chars; keep headroom. */
const MAX_CMDLINE = 30000

const quote = (a: string) => `"${a.replace(/"/g, '\\"')}"`

function helperDll(env: NodeJS.ProcessEnv): string {
  const base = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  return path.join(base, 'ist', 'supervisor', `istlaunch-v${HELPER_VERSION}.dll`)
}

/** PowerShell helper. Inputs come through IST_LAUNCH_* env vars (no quoting through -Command). */
export const HELPER_PS = String.raw`
$ErrorActionPreference = 'Stop'
$cmd = $env:IST_LAUNCH_CMD; $wmiCmd = $env:IST_LAUNCH_WMI_CMD; $taskArgs = $env:IST_LAUNCH_TASK_ARGS; $node = $env:IST_LAUNCH_NODE
$cwd = $env:IST_LAUNCH_CWD; $dll = $env:IST_LAUNCH_DLL; $force = $env:IST_LAUNCH_FORCE
Remove-Item Env:IST_LAUNCH_CMD, Env:IST_LAUNCH_WMI_CMD, Env:IST_LAUNCH_TASK_ARGS, Env:IST_LAUNCH_NODE, Env:IST_LAUNCH_CWD, Env:IST_LAUNCH_DLL, Env:IST_LAUNCH_FORCE -ErrorAction SilentlyContinue
$src = @'
using System; using System.Runtime.InteropServices;
public static class IstLaunch {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct SI { public int cb; public string r, d, t; public int x,y,w,h,xc,yc,fa,fl; public short sw, cb2; public IntPtr r2, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] public struct PI { public IntPtr hp, ht; public int pid, tid; }
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcess(string app, string cmd, IntPtr pa, IntPtr ta, bool inh, uint flags, IntPtr env, string cwd, ref SI si, out PI pi);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr p, IntPtr job, out bool r);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr tok);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr tok, int cls, IntPtr buf, int len, out int ret);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr sid, uint n);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
  public static bool InJob() { bool r = false; IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out r); return r; }
  /** Integrity RID of this process (0x2000 Medium, 0x3000 High); -1 unknown. */
  public static int Integrity() {
    IntPtr tok; if (!OpenProcessToken(GetCurrentProcess(), 0x0008, out tok)) return -1;
    try {
      int len; GetTokenInformation(tok, 25, IntPtr.Zero, 0, out len);
      IntPtr buf = Marshal.AllocHGlobal(len);
      try {
        if (!GetTokenInformation(tok, 25, buf, len, out len)) return -1;
        IntPtr sid = Marshal.ReadIntPtr(buf);
        int n = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
        return Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(n - 1)));
      } finally { Marshal.FreeHGlobal(buf); }
    } finally { CloseHandle(tok); }
  }
  public static string Run(string cmd, string cwd, bool breakaway) {
    uint flags = 0x00000008 | 0x00000200 | 0x08000000; // DETACHED | NEW_PROCESS_GROUP | NO_WINDOW
    if (breakaway) flags |= 0x01000000; // CREATE_BREAKAWAY_FROM_JOB
    var si = new SI(); si.cb = Marshal.SizeOf(si); PI pi;
    if (!CreateProcess(null, cmd, IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, cwd, ref si, out pi))
      return "FAIL " + Marshal.GetLastWin32Error();
    CloseHandle(pi.hp); CloseHandle(pi.ht);
    return (breakaway ? "breakaway " : "plain ") + pi.pid;
  }
}
'@
try {
  if (-not (Test-Path $dll)) {
    New-Item -ItemType Directory -Force -Path (Split-Path $dll) | Out-Null
    $tmp = "$dll.$PID.tmp"
    Add-Type -TypeDefinition $src -OutputAssembly $tmp
    Move-Item -Force $tmp $dll
  }
  Add-Type -Path $dll
} catch {
  Add-Type -TypeDefinition $src
}
function ViaWmi {
  if (-not $wmiCmd) { return 'FAIL wmi-cmdline-too-long' }
  $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $wmiCmd; CurrentDirectory = $cwd }
  if ($res.ReturnValue -eq 0) { "wmi $($res.ProcessId)" } else { "FAIL wmi=$($res.ReturnValue)" }
}
function ViaTask {
  if (-not $taskArgs) { return 'FAIL task-args-too-long' }
  $name = 'ist-supervisor-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  try {
    $a = New-ScheduledTaskAction -Execute $node -Argument $taskArgs -WorkingDirectory $cwd
    $p = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
    $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances Parallel -Hidden
    Register-ScheduledTask -TaskName $name -Action $a -Principal $p -Settings $s -Force | Out-Null
    Start-ScheduledTask -TaskName $name
    # env-launch starts the entry detached and exits: the task ends on its own (no logged-on user → never runs)
    $deadline = (Get-Date).AddSeconds(8)
    do {
      Start-Sleep -Milliseconds 150
      $info = Get-ScheduledTaskInfo -TaskName $name
      $st = (Get-ScheduledTask -TaskName $name).State
    } while (($st -eq 'Running' -or $info.LastTaskResult -eq 267011) -and (Get-Date) -lt $deadline)
    if ($st -ne 'Running' -and $info.LastTaskResult -eq 0) { 'task 0' } else { "FAIL task state=$st result=$($info.LastTaskResult)" }
  } catch { "FAIL task $($_.Exception.Message)" } finally {
    Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
  }
}
$inJob = [IstLaunch]::InJob(); $il = [IstLaunch]::Integrity()
$needMedium = ($il -ge 0x3000) -or ($il -lt 0)
if ($force -eq 'wmi') { ViaWmi; exit 0 }
if ($force -eq 'breakaway') { $r = [IstLaunch]::Run($cmd, $cwd, $true); if ($r -like 'FAIL 5') { ViaWmi } else { $r }; exit 0 }
if ($force -ne 'task' -and -not $inJob -and -not $needMedium) { [IstLaunch]::Run($cmd, $cwd, $false); exit 0 }
$t = ViaTask
if ($t -like 'task *') { $t; exit 0 }
[Console]::Error.WriteLine("task launch failed: $t")
$r = [IstLaunch]::Run($cmd, $cwd, $inJob)
if ($r -like 'FAIL 5') { ViaWmi } else { $r }
`

function defaultRunHelper(script: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string> {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { env, timeout: timeoutMs, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(String(stdout))),
    )
  })
}

function defaultNodeSpawn(exe: string, args: string[], env: NodeJS.ProcessEnv): void {
  nodeSpawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true, env }).unref()
}

/**
 * Start `node <js>` detached with `env`, outside the caller's Job on win32. Resolves with the method
 * used. Never rejects for a helper failure (falls back to the Node spawn).
 */
export async function spawnDetachedOutsideJob(js: string, env: NodeJS.ProcessEnv, deps: LaunchDeps = {}): Promise<LaunchMethod> {
  const platform = deps.platform ?? process.platform
  const spawnFallback = deps.nodeSpawn ?? defaultNodeSpawn
  const log = deps.log ?? (() => {})
  if (platform !== 'win32' || env.IST_SUPERVISOR_BREAKAWAY === '0') {
    spawnFallback(process.execPath, [js], env)
    return 'node'
  }
  const node = process.execPath
  const cmd = `${quote(node)} ${quote(js)}`
  const envB64 = Buffer.from(JSON.stringify(env), 'utf8').toString('base64')
  let wmiCmd = `${quote(node)} ${quote(ENV_LAUNCH_JS)} ${envB64} ${quote(js)}`
  if (wmiCmd.length > MAX_CMDLINE) wmiCmd = ''
  // task: only IST_* (supervisor config) is handed over and merged into the user's own environment
  const istEnv = Object.fromEntries(Object.entries(env).filter(([k, v]) => /^IST_/i.test(k) && typeof v === 'string'))
  let taskArgs = `${quote(ENV_LAUNCH_JS)} --merge-detach ${Buffer.from(JSON.stringify(istEnv), 'utf8').toString('base64')} ${quote(js)}`
  if (taskArgs.length > MAX_CMDLINE) taskArgs = ''
  const helperEnv: NodeJS.ProcessEnv = {
    ...env,
    IST_LAUNCH_CMD: cmd,
    IST_LAUNCH_WMI_CMD: wmiCmd,
    IST_LAUNCH_TASK_ARGS: taskArgs,
    IST_LAUNCH_NODE: node,
    IST_LAUNCH_CWD: process.cwd(),
    IST_LAUNCH_DLL: helperDll(env),
    IST_LAUNCH_FORCE: ['task', 'breakaway', 'wmi'].includes(env.IST_SUPERVISOR_LAUNCH ?? '') ? env.IST_SUPERVISOR_LAUNCH : '',
  }
  try {
    const out = (await (deps.runHelper ?? defaultRunHelper)(HELPER_PS, helperEnv, 30_000)).trim().split(/\r?\n/).pop() ?? ''
    const m = /^(plain|task|breakaway|wmi) (\d+)$/.exec(out)
    if (m) {
      log(`[conpty] supervisor started via ${m[1]}${m[1] === 'task' ? '' : ` (pid ${m[2]})`}`)
      return m[1] as LaunchMethod
    }
    log(`[conpty] launch helper: ${out || '(no output)'} → node spawn`)
  } catch (e) {
    log(`[conpty] launch helper failed: ${(e as Error).message} → node spawn`)
  }
  spawnFallback(process.execPath, [js], env)
  return 'node'
}
