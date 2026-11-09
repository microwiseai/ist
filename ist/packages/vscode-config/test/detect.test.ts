import { describe, expect, it } from 'vitest'
import { detectVSCodeTargets, detectVariant } from '../src/detect.js'

const LHOME = '/home/u'
const WHOME = 'C:\\Users\\u'
const WIN_APPDATA = 'C:\\Users\\u\\AppData\\Roaming'

type Row = {
  name: string
  platform: NodeJS.Platform
  home: string
  env: Record<string, string>
  host?: string
  variant?: string
  path?: string
  kind?: string
  restart?: boolean
  inVSCode?: boolean
  noTarget?: boolean
}

const ROWS: Row[] = [
  // ---- not in VS Code ----
  { name: 'plain shell', platform: 'linux', home: LHOME, env: {}, inVSCode: false },
  {
    name: 'inside tmux with leftover VS Code env',
    platform: 'linux',
    home: LHOME,
    env: { TERM_PROGRAM: 'tmux', VSCODE_IPC_HOOK_CLI: '/run/x.sock', VSCODE_GIT_ASKPASS_NODE: '/home/u/.vscode-server/bin/c/node' },
    inVSCode: false,
  },
  { name: 'iTerm', platform: 'darwin', home: '/Users/u', env: { TERM_PROGRAM: 'iTerm.app' }, inVSCode: false },

  // ---- desktop ----
  {
    name: 'mac Code',
    platform: 'darwin',
    home: '/Users/u',
    env: { TERM_PROGRAM: 'vscode', VSCODE_GIT_ASKPASS_NODE: '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)' },
    host: 'desktop', variant: 'code', kind: 'desktop-user', restart: false,
    path: '/Users/u/Library/Application Support/Code/User/settings.json',
  },
  {
    name: 'mac Insiders (version suffix)',
    platform: 'darwin',
    home: '/Users/u',
    env: { TERM_PROGRAM: 'vscode', TERM_PROGRAM_VERSION: '1.99.0-insider' },
    host: 'desktop', variant: 'code-insiders',
    path: '/Users/u/Library/Application Support/Code - Insiders/User/settings.json',
  },
  {
    name: 'mac Cursor',
    platform: 'darwin',
    home: '/Users/u',
    env: { TERM_PROGRAM: 'vscode', VSCODE_GIT_ASKPASS_NODE: '/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)' },
    host: 'desktop', variant: 'cursor',
    path: '/Users/u/Library/Application Support/Cursor/User/settings.json',
  },
  {
    name: 'win Code (APPDATA)',
    platform: 'win32',
    home: WHOME,
    env: { TERM_PROGRAM: 'vscode', APPDATA: WIN_APPDATA, VSCODE_GIT_ASKPASS_NODE: 'C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe' },
    host: 'desktop', variant: 'code', kind: 'desktop-user',
    path: 'C:\\Users\\u\\AppData\\Roaming\\Code\\User\\settings.json',
  },
  {
    name: 'win Insiders',
    platform: 'win32',
    home: WHOME,
    env: { TERM_PROGRAM: 'vscode', APPDATA: WIN_APPDATA, VSCODE_GIT_ASKPASS_NODE: 'C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code Insiders\\Code - Insiders.exe' },
    host: 'desktop', variant: 'code-insiders',
    path: 'C:\\Users\\u\\AppData\\Roaming\\Code - Insiders\\User\\settings.json',
  },
  {
    name: 'win VSCodium',
    platform: 'win32',
    home: WHOME,
    env: { TERM_PROGRAM: 'vscode', APPDATA: WIN_APPDATA, VSCODE_GIT_ASKPASS_NODE: 'C:\\Program Files\\VSCodium\\VSCodium.exe' },
    host: 'desktop', variant: 'vscodium',
    path: 'C:\\Users\\u\\AppData\\Roaming\\VSCodium\\User\\settings.json',
  },
  {
    name: 'win Cursor (CURSOR_TRACE_ID)',
    platform: 'win32',
    home: WHOME,
    env: { TERM_PROGRAM: 'vscode', APPDATA: WIN_APPDATA, CURSOR_TRACE_ID: 'abc' },
    host: 'desktop', variant: 'cursor',
    path: 'C:\\Users\\u\\AppData\\Roaming\\Cursor\\User\\settings.json',
  },
  {
    name: 'linux Code',
    platform: 'linux',
    home: LHOME,
    env: { TERM_PROGRAM: 'vscode', VSCODE_GIT_ASKPASS_NODE: '/usr/share/code/code' },
    host: 'desktop', variant: 'code',
    path: '/home/u/.config/Code/User/settings.json',
  },
  {
    name: 'linux Code + XDG_CONFIG_HOME',
    platform: 'linux',
    home: LHOME,
    env: { TERM_PROGRAM: 'vscode', XDG_CONFIG_HOME: '/xdg' },
    host: 'desktop', path: '/xdg/Code/User/settings.json',
  },
  {
    name: 'linux flatpak',
    platform: 'linux',
    home: LHOME,
    env: { TERM_PROGRAM: 'vscode', FLATPAK_ID: 'com.visualstudio.code' },
    host: 'desktop', kind: 'flatpak-user',
    path: '/home/u/.var/app/com.visualstudio.code/config/Code/User/settings.json',
  },
  {
    name: 'portable',
    platform: 'win32',
    home: WHOME,
    env: { TERM_PROGRAM: 'vscode', VSCODE_PORTABLE: 'D:\\vscode\\data' },
    host: 'desktop', kind: 'portable-user',
    path: 'D:\\vscode\\data\\user-data\\User\\settings.json',
  },
  {
    name: 'desktop with VSCODE_IPC_HOOK_CLI but no SSH stays desktop',
    platform: 'linux',
    home: LHOME,
    env: { TERM_PROGRAM: 'vscode', VSCODE_IPC_HOOK_CLI: '/run/user/1000/vscode-ipc-x.sock' },
    host: 'desktop', path: '/home/u/.config/Code/User/settings.json',
  },

  // ---- server / remote ----
  {
    name: 'WSL (real env shape: askpass under ~/.vscode-server)',
    platform: 'linux',
    home: LHOME,
    env: {
      TERM_PROGRAM: 'vscode',
      WSL_DISTRO_NAME: 'Ubuntu-24.04',
      VSCODE_IPC_HOOK_CLI: '/run/user/1000/vscode-ipc-x.sock',
      VSCODE_GIT_ASKPASS_NODE: '/home/u/.vscode-server/bin/2c33b50/node',
    },
    host: 'wsl', variant: 'code', kind: 'server-machine', restart: false,
    path: '/home/u/.vscode-server/data/Machine/settings.json',
  },
  {
    name: 'WSL without askpass → default Machine, never ~/.config',
    platform: 'linux',
    home: LHOME,
    env: { TERM_PROGRAM: 'vscode', WSL_DISTRO_NAME: 'Ubuntu' },
    host: 'wsl', kind: 'server-machine',
    path: '/home/u/.vscode-server/data/Machine/settings.json',
  },
  {
    name: 'Remote-SSH new CLI layout',
    platform: 'linux',
    home: LHOME,
    env: {
      TERM_PROGRAM: 'vscode',
      SSH_CONNECTION: '1.2.3.4 5 6.7.8.9 22',
      VSCODE_IPC_HOOK_CLI: '/run/user/1000/vscode-ipc-x.sock',
      VSCODE_GIT_ASKPASS_NODE: '/home/u/.vscode-server/cli/servers/Stable-abc/server/node',
    },
    host: 'remote-ssh', variant: 'code', path: '/home/u/.vscode-server/data/Machine/settings.json',
  },
  {
    name: 'Remote-SSH Insiders',
    platform: 'linux',
    home: LHOME,
    env: { TERM_PROGRAM: 'vscode', SSH_CONNECTION: 'x', VSCODE_GIT_ASKPASS_NODE: '/home/u/.vscode-server-insiders/bin/c/node' },
    host: 'remote-ssh', variant: 'code-insiders', path: '/home/u/.vscode-server-insiders/data/Machine/settings.json',
  },
  {
    name: 'Remote-SSH Cursor',
    platform: 'linux',
    home: LHOME,
    env: { TERM_PROGRAM: 'vscode', SSH_CONNECTION: 'x', VSCODE_GIT_ASKPASS_NODE: '/home/u/.cursor-server/bin/c/node' },
    host: 'remote-ssh', variant: 'cursor', path: '/home/u/.cursor-server/data/Machine/settings.json',
  },
  {
    name: 'Remote-SSH without askpass (ipc hook + ssh)',
    platform: 'linux',
    home: LHOME,
    env: { TERM_PROGRAM: 'vscode', SSH_CONNECTION: 'x', VSCODE_IPC_HOOK_CLI: '/tmp/vscode-ipc.sock' },
    host: 'remote-ssh', path: '/home/u/.vscode-server/data/Machine/settings.json',
  },
  {
    name: 'Remote-SSH to Windows host',
    platform: 'win32',
    home: WHOME,
    env: { TERM_PROGRAM: 'vscode', SSH_CONNECTION: 'x', APPDATA: WIN_APPDATA, VSCODE_GIT_ASKPASS_NODE: 'C:\\Users\\u\\.vscode-server\\bin\\c\\node.exe' },
    host: 'remote-ssh', path: 'C:\\Users\\u\\.vscode-server\\data\\Machine\\settings.json',
  },
  {
    name: 'Dev Container',
    platform: 'linux',
    home: '/root',
    env: { TERM_PROGRAM: 'vscode', REMOTE_CONTAINERS: 'true' },
    host: 'container', path: '/root/.vscode-server/data/Machine/settings.json',
  },
  {
    name: 'Codespaces',
    platform: 'linux',
    home: '/home/codespace',
    env: { TERM_PROGRAM: 'vscode', CODESPACES: 'true' },
    host: 'codespaces', path: '/home/codespace/.vscode-remote/data/Machine/settings.json',
  },
  {
    name: 'serve-web with explicit server-data-dir (VSCODE_AGENT_FOLDER)',
    platform: 'win32',
    home: WHOME,
    env: {
      TERM_PROGRAM: 'vscode',
      VSCODE_AGENT_FOLDER: 'C:\\vscode\\server-data',
      VSCODE_GIT_ASKPASS_NODE: 'C:\\Users\\u\\.vscode\\cli\\serve-web\\abc\\node.exe',
    },
    host: 'serve-web', restart: true, kind: 'server-machine',
    path: 'C:\\vscode\\server-data\\data\\Machine\\settings.json',
  },
  {
    name: 'serve-web with unknown data dir → no guess',
    platform: 'win32',
    home: WHOME,
    env: { TERM_PROGRAM: 'vscode', VSCODE_GIT_ASKPASS_NODE: 'C:\\Users\\u\\.vscode\\cli\\serve-web\\abc\\node.exe' },
    host: 'serve-web', noTarget: true,
  },
]

describe('detectVSCodeTargets — environment table', () => {
  for (const row of ROWS) {
    it(row.name, () => {
      const d = detectVSCodeTargets({ env: row.env, platform: row.platform, home: row.home })
      if (row.inVSCode === false) {
        expect(d.inVSCode).toBe(false)
        expect(d.targets).toEqual([])
        return
      }
      expect(d.inVSCode).toBe(true)
      if (row.host) expect(d.host).toBe(row.host)
      if (row.variant) expect(d.variant).toBe(row.variant)
      if (row.noTarget) {
        expect(d.targets).toEqual([])
        expect(d.notes.join(' ')).toMatch(/serve-web/)
        return
      }
      expect(d.targets).toHaveLength(1)
      const t = d.targets[0]!
      if (row.path) expect(t.path).toBe(row.path)
      if (row.kind) expect(t.kind).toBe(row.kind)
      if (row.restart !== undefined) expect(t.requiresRestart).toBe(row.restart)
      expect(t.scope).toBe(t.kind === 'server-machine' ? 'Machine' : 'User')
    })
  }

  it('WSL never targets the linux desktop ~/.config path', () => {
    const d = detectVSCodeTargets({ env: { TERM_PROGRAM: 'vscode', WSL_DISTRO_NAME: 'Ubuntu' }, platform: 'linux', home: LHOME })
    expect(d.targets[0]!.path).not.toContain('.config')
    expect(d.notes.join(' ')).toMatch(/client-side User settings/)
  })
})

describe('detectVariant', () => {
  it('defaults to code', () => expect(detectVariant({})).toBe('code'))
  it('windsurf from path', () => expect(detectVariant({ VSCODE_GIT_ASKPASS_NODE: '/opt/Windsurf/windsurf' })).toBe('windsurf'))
  it('vscodium insiders', () =>
    expect(detectVariant({ VSCODE_GIT_ASKPASS_NODE: '/opt/vscodium-insiders/codium' })).toBe('vscodium-insiders'))
})
