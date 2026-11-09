/**
 * F1/F7 (owner decision 11/04): a control plane that ended up at HIGH integrity (started from an
 * SSH shell or an elevated terminal, when the Medium scheduled-task launch was not possible) gets
 * its control pipe's security replaced by:
 *   DACL  = protected, current user + SYSTEM only (never Everyone / all accounts)
 *   label = Medium, no-write-up
 * so the user's normal (Medium) desktop clients can connect, and nobody else can. Without it a
 * Medium client gets `connect EPERM` (High label from the SSH token).
 *
 * Node cannot set a pipe security descriptor, so a PowerShell helper (C#) opens the pipe with
 * READ_CONTROL|WRITE_DAC|WRITE_OWNER and calls SetSecurityInfo. A Medium process does nothing.
 * IST_SUPERVISOR_PIPE_ACL=0 disables it.
 */
import { execFile } from 'node:child_process'

export const PIPE_ACL_PS = String.raw`
$ErrorActionPreference = 'Stop'
$pipe = $env:IST_ACL_PIPE
Remove-Item Env:IST_ACL_PIPE -ErrorAction SilentlyContinue
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class IstPipeAcl {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateFile(string n, uint a, uint s, IntPtr sa, uint c, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool WaitNamedPipe(string n, uint ms);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr p, uint a, out IntPtr t);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr t, int c, IntPtr b, int l, out int r);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr s, uint n);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr s);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string s, uint rev, out IntPtr sd, out uint size);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetSecurityDescriptorDacl(IntPtr sd, out bool present, out IntPtr acl, out bool def);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetSecurityDescriptorSacl(IntPtr sd, out bool present, out IntPtr acl, out bool def);
  [DllImport("advapi32.dll")] static extern uint SetSecurityInfo(IntPtr h, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);
  public static int Integrity() {
    IntPtr tok; if (!OpenProcessToken(GetCurrentProcess(), 0x0008, out tok)) return -1;
    try { int len; GetTokenInformation(tok, 25, IntPtr.Zero, 0, out len); IntPtr b = Marshal.AllocHGlobal(len);
      try { if (!GetTokenInformation(tok, 25, b, len, out len)) return -1; IntPtr sid = Marshal.ReadIntPtr(b);
        int n = Marshal.ReadByte(GetSidSubAuthorityCount(sid)); return Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(n - 1))); }
      finally { Marshal.FreeHGlobal(b); } } finally { CloseHandle(tok); }
  }
  public static string Protect(string pipe, string userSid) {
    string sddl = "D:P(A;;GA;;;" + userSid + ")(A;;GA;;;SY)S:(ML;;NW;;;ME)";
    IntPtr h = new IntPtr(-1);
    for (int i = 0; i < 20; i++) {
      h = CreateFile(pipe, 0x00020000 | 0x00040000 | 0x00080000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      if (h != new IntPtr(-1)) break;
      int e = Marshal.GetLastWin32Error();
      if (e != 231) return "FAIL open " + e; // 231 = ERROR_PIPE_BUSY
      WaitNamedPipe(pipe, 500);
    }
    if (h == new IntPtr(-1)) return "FAIL open busy";
    IntPtr sd; uint size;
    try {
      if (!ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out sd, out size)) return "FAIL sddl " + Marshal.GetLastWin32Error();
      bool p, d; IntPtr dacl, sacl;
      GetSecurityDescriptorDacl(sd, out p, out dacl, out d); GetSecurityDescriptorSacl(sd, out p, out sacl, out d);
      // 6 = SE_KERNEL_OBJECT; DACL | LABEL | PROTECTED_DACL
      uint r = SetSecurityInfo(h, 6, 0x4 | 0x10 | 0x80000000, IntPtr.Zero, IntPtr.Zero, dacl, sacl);
      LocalFree(sd);
      return r == 0 ? "protected" : "FAIL set " + r;
    } finally { CloseHandle(h); }
  }
}
'@
$il = [IstPipeAcl]::Integrity()
if ($il -ge 0 -and $il -lt 0x3000) { 'medium'; exit 0 }
[IstPipeAcl]::Protect($pipe, [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
`

/**
 * win32: if this process runs above Medium integrity, restrict `pipe` to the current user + Medium
 * label. Resolves with the helper's verdict ('medium' = nothing to do, 'protected', 'FAIL …',
 * 'skipped'). Never rejects.
 */
export function protectPipeIfElevated(
  pipe: string,
  opts: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; run?: (script: string, env: NodeJS.ProcessEnv) => Promise<string> } = {},
): Promise<string> {
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  if (platform !== 'win32' || env.IST_SUPERVISOR_PIPE_ACL === '0') return Promise.resolve('skipped')
  const run =
    opts.run ??
    ((script: string, e: NodeJS.ProcessEnv) =>
      new Promise<string>((resolve, reject) =>
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
          { env: e, timeout: 30_000, windowsHide: true },
          (err, out) => (err ? reject(err) : resolve(String(out))),
        ),
      ))
  return run(PIPE_ACL_PS, { ...env, IST_ACL_PIPE: pipe }).then(
    (out) => out.trim().split(/\r?\n/).pop() || 'FAIL (no output)',
    (e) => `FAIL ${(e as Error).message}`,
  )
}
