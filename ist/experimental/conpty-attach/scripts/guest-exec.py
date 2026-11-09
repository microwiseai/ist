#!/usr/bin/env python3
# Thin JSON bridge over the winbox paramiko harness (guest.py, SSH :2222 password auth).
# Used by f2-webdrive-verify.mjs for setup/assert steps (the vscode-web-driver's own ssh() is
# key-only/BatchMode, but winbox uses password auth). Usage:
#   guest-exec.py cmd "<cmd line>"      -> run via cmd /c, JSON {out,err,rc}
#   guest-exec.py ps  "<powershell>"    -> run PowerShell, JSON {out,err,rc}
#   guest-exec.py put "<local>|>' <remote>"  -> SFTP upload, JSON {out=size}
import sys, json
sys.path.insert(0, '/home/crimson/manager24/workspace-center/integrated-session-tools/experimental/win-dev/packages/winbox-consumer-e2e/integrated/driver')
import guest

mode = sys.argv[1]
payload = sys.argv[2]
try:
    if mode == 'cmd':
        out, err, rc = guest.cmd(payload, t=180)
    elif mode == 'ps':
        out, err, rc = guest.ps(payload, t=180)
    elif mode == 'put':
        local, remote = payload.split('|>')
        sz = guest.put(local.strip(), remote.strip())
        out, err, rc = str(sz), '', 0
    else:
        out, err, rc = '', 'unknown mode ' + mode, 2
    print(json.dumps({'out': out, 'err': err, 'rc': rc}))
finally:
    guest.close()
