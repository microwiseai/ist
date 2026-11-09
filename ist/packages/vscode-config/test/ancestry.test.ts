import { describe, expect, it } from 'vitest'
import { dataDirFromLogsPath, findServerDataDir, findServerDataDirInEnv, readProcessAncestry, windowsAncestryScript } from '../src/ancestry.js'
import { detectVSCodeTargetsAsync } from '../src/detect.js'

// Shapes measured by win-tabtitle-webcheck-poc (README "ancestry", Windows serve-web).
const WIN_CHAIN = [
  'C:\\Users\\u\\.vscode\\cli\\serve-web\\abc\\node.exe "c:\\Users\\u\\.vscode\\cli\\serve-web\\abc\\out\\bootstrap-fork" --type=ptyHost --logsPath C:\\poc\\tabtitle-web\\data\\data\\logs\\20261104T101010',
  'C:\\Users\\u\\.vscode\\cli\\serve-web\\abc\\node.exe C:\\Users\\u\\.vscode\\cli\\serve-web\\abc\\out\\server-main.js --socket-path \\\\.\\pipe\\x --server-data-dir C:\\poc\\tabtitle-web\\data --connection-token-file C:\\t',
  'C:\\WINDOWS\\system32\\cmd.exe /C "…\\bin\\code-server.cmd" --server-data-dir C:\\poc\\tabtitle-web\\data',
  '"C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code-tunnel.exe" serve-web --host 127.0.0.1 --port 8790 --server-data-dir C:\\poc\\tabtitle-web\\data',
]

describe('findServerDataDir', () => {
  it('Windows serve-web chain → --server-data-dir', () => {
    expect(findServerDataDir(['pwsh.exe -NoLogo', ...WIN_CHAIN])).toBe('C:\\poc\\tabtitle-web\\data')
  })
  it('falls back to ptyHost --logsPath when no --server-data-dir is visible', () => {
    expect(findServerDataDir([WIN_CHAIN[0]!])).toBe('C:\\poc\\tabtitle-web\\data')
  })
  it('quoted path with spaces and = form', () => {
    expect(findServerDataDir(['node server-main.js --server-data-dir "C:\\My Data\\vs"'])).toBe('C:\\My Data\\vs')
    expect(findServerDataDir(['node server-main.js --server-data-dir=/srv/vs data'])).toBe('/srv/vs')
  })
  it('Linux chain', () => {
    expect(
      findServerDataDir([
        'bash',
        '/home/u/.vscode/cli/serve-web/abc/node /home/u/.vscode/cli/serve-web/abc/out/bootstrap-fork --type=ptyHost --logsPath /home/u/sw/data/logs/20261104T1',
        '/home/u/.vscode/cli/serve-web/abc/node /home/u/.vscode/cli/serve-web/abc/out/server-main.js --server-data-dir /home/u/sw',
      ]),
    ).toBe('/home/u/sw')
  })
  it('nothing → undefined', () => {
    expect(findServerDataDir([])).toBeUndefined()
    expect(findServerDataDir(['bash', 'node /x/isesh start a', 'node --logsPath /tmp/other'])).toBeUndefined()
  })
  it('dataDirFromLogsPath', () => {
    expect(dataDirFromLogsPath('C:\\d\\data\\logs\\2026')).toBe('C:\\d')
    expect(dataDirFromLogsPath('/d/data/logs/2026/')).toBe('/d')
    expect(dataDirFromLogsPath('/d/logs/2026')).toBeUndefined()
  })
})

describe('detectVSCodeTargetsAsync — serve-web', () => {
  const env = { TERM_PROGRAM: 'vscode', VSCODE_GIT_ASKPASS_NODE: 'C:\\Users\\u\\.vscode\\cli\\serve-web\\abc\\node.exe' }

  it('ancestry with data dir → Machine target, requiresRestart', async () => {
    const d = await detectVSCodeTargetsAsync({ env, platform: 'win32', home: 'C:\\Users\\u', ancestry: async () => WIN_CHAIN })
    expect(d.host).toBe('serve-web')
    expect(d.targets).toEqual([
      expect.objectContaining({
        kind: 'server-machine',
        scope: 'Machine',
        path: 'C:\\poc\\tabtitle-web\\data\\data\\Machine\\settings.json',
        requiresRestart: true,
      }),
    ])
  })
  it('ancestry without data dir → no target + note (unchanged behaviour)', async () => {
    const d = await detectVSCodeTargetsAsync({ env, platform: 'win32', home: 'C:\\Users\\u', ancestry: async () => ['pwsh.exe'] })
    expect(d.targets).toEqual([])
    expect(d.notes.join(' ')).toMatch(/serve-web data dir unknown/)
  })
  it('ancestry throwing → no target, no throw', async () => {
    const d = await detectVSCodeTargetsAsync({
      env,
      platform: 'win32',
      ancestry: async () => {
        throw new Error('boom')
      },
    })
    expect(d.targets).toEqual([])
  })
  it('VSCODE_AGENT_FOLDER still wins and ancestry is not consulted', async () => {
    let called = false
    const d = await detectVSCodeTargetsAsync({
      env: { ...env, VSCODE_AGENT_FOLDER: 'C:\\agent' },
      platform: 'win32',
      ancestry: async () => {
        called = true
        return WIN_CHAIN
      },
    })
    expect(called).toBe(false)
    expect(d.targets[0]!.path).toBe('C:\\agent\\data\\Machine\\settings.json')
  })
  it('desktop never walks ancestry', async () => {
    let called = false
    const d = await detectVSCodeTargetsAsync({
      env: { TERM_PROGRAM: 'vscode' },
      platform: 'linux',
      home: '/home/u',
      ancestry: async () => {
        called = true
        return []
      },
    })
    expect(called).toBe(false)
    expect(d.host).toBe('desktop')
  })
})

describe('findServerDataDirInEnv (pre-check, no spawn)', () => {
  it('extension-leaked workspaceStorage path (Windows)', () => {
    expect(
      findServerDataDirInEnv({ PYTHONSTARTUP: 'C:\\poc\\sw\\data\\User\\workspaceStorage\\abc\\ms-python.python\\pythonrc.py' }),
    ).toBe('C:\\poc\\sw')
  })
  it('linux path', () => {
    expect(findServerDataDirInEnv({ X: '/home/u/sw/data/logs/2026' })).toBe('/home/u/sw')
  })
  it('ignores install paths, PATH, and unrelated values', () => {
    expect(
      findServerDataDirInEnv({
        VSCODE_GIT_ASKPASS_NODE: 'C:\\Users\\u\\.vscode\\cli\\serve-web\\abc\\node.exe',
        PATH: '/x/data/User/bin',
        HOME: '/home/u',
      }),
    ).toBeUndefined()
  })
  it('async detector uses env hit and never walks ancestry', async () => {
    let called = false
    const d = await detectVSCodeTargetsAsync({
      env: {
        TERM_PROGRAM: 'vscode',
        VSCODE_GIT_ASKPASS_NODE: 'C:\\Users\\u\\.vscode\\cli\\serve-web\\abc\\node.exe',
        PYTHONSTARTUP: 'C:\\poc\\sw\\data\\User\\workspaceStorage\\a\\p.py',
      },
      platform: 'win32',
      ancestry: async () => {
        called = true
        return []
      },
    })
    expect(called).toBe(false)
    expect(d.targets[0]).toMatchObject({ path: 'C:\\poc\\sw\\data\\Machine\\settings.json', requiresRestart: true })
    expect(d.signals.join(' ')).toMatch(/env:server-data-dir/)
  })
})

describe('readProcessAncestry', () => {
  it('linux: real /proc walk returns this test runner’s ancestors', async () => {
    if (process.platform !== 'linux') return
    const a = await readProcessAncestry({ platform: 'linux' })
    expect(a.length).toBeGreaterThan(0)
    expect(a.every((s) => typeof s === 'string')).toBe(true)
  })
  it('unknown platform → []', async () => {
    expect(await readProcessAncestry({ platform: 'aix' })).toEqual([])
  })
  it('windows script walks parents with one PowerShell process', () => {
    const s = windowsAncestryScript(1234)
    expect(s).toContain('$id=1234')
    expect(s).toContain('Win32_Process')
    expect(s).toContain('ParentProcessId')
  })
})
