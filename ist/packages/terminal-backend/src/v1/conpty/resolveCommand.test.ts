import { describe, expect, it } from 'vitest'
import { envPath, resolveWin32Argv } from './resolveCommand.js'
import { InvalidOptionError } from '../errors.js'

const CMD = 'C:\\Windows\\system32\\cmd.exe'
const PS = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File']

/** PATH-scan deps over a virtual file set (case-insensitive, like NTFS). */
function fs(path: string[], files: string[]) {
  const set = new Set(files.map((f) => f.toLowerCase()))
  const seen: string[] = []
  return { deps: { path: path.join(';'), comspec: CMD, exists: (p: string) => (seen.push(p), set.has(p.toLowerCase())) }, seen }
}
const where = (map: Record<string, string[]>) => ({ where: async (n: string) => map[n] ?? [], comspec: CMD })

describe('resolveWin32Argv — rule D (= loggable-core 0.9.0), PATH scan', () => {
  it('same directory: .exe > .cmd > .bat > extensionless POSIX shim', async () => {
    const { deps } = fs(['C:\\nodejs'], ['C:\\nodejs\\npm', 'C:\\nodejs\\npm.cmd', 'C:\\nodejs\\npm.ps1', 'C:\\nodejs\\node', 'C:\\nodejs\\node.exe', 'C:\\nodejs\\t.bat', 'C:\\nodejs\\t'])
    expect(await resolveWin32Argv(['npm', 'run', 'a b'], deps)).toEqual({ command: CMD, args: ['/c', 'C:\\nodejs\\npm.cmd', 'run', 'a b'] })
    expect(await resolveWin32Argv(['node', '-v'], deps)).toEqual({ command: 'C:\\nodejs\\node.exe', args: ['-v'] })
    expect(await resolveWin32Argv(['t'], deps)).toEqual({ command: CMD, args: ['/c', 'C:\\nodejs\\t.bat'] })
  })

  it('PATH order wins across directories (a later .exe does NOT beat an earlier .cmd — the "other tool shim" fix)', async () => {
    const { deps } = fs(['C:\\npm', 'C:\\Users\\u\\.local\\bin'], ['C:\\npm\\claude', 'C:\\npm\\claude.cmd', 'C:\\Users\\u\\.local\\bin\\claude.exe'])
    expect(await resolveWin32Argv(['claude', '-p', 'x'], deps)).toEqual({ command: CMD, args: ['/c', 'C:\\npm\\claude.cmd', '-p', 'x'] })
    const { deps: d2 } = fs(['C:\\Users\\u\\.local\\bin', 'C:\\npm'], ['C:\\npm\\claude.cmd', 'C:\\Users\\u\\.local\\bin\\claude.exe'])
    expect(await resolveWin32Argv(['claude', '-p', 'a&b'], d2)).toEqual({ command: 'C:\\Users\\u\\.local\\bin\\claude.exe', args: ['-p', 'a&b'] })
  })

  it('PATHEXT is irrelevant: .cmd found even when only an extensionless shim sits earlier', async () => {
    const { deps } = fs(['C:\\git\\usr\\bin', 'C:\\npm'], ['C:\\git\\usr\\bin\\gemini', 'C:\\npm\\gemini.cmd'])
    expect((await resolveWin32Argv(['gemini'], deps)).args.slice(0, 2)).toEqual(['/c', 'C:\\npm\\gemini.cmd'])
  })

  it('.ps1 only (anywhere on PATH, nothing runnable) → powershell -NoProfile -ExecutionPolicy Bypass -File', async () => {
    const { deps } = fs(['C:\\s', 'C:\\t'], ['C:\\s\\onlyps', 'C:\\t\\onlyps.ps1', 'C:\\t\\x.ps1', 'C:\\z\\later.ps1'])
    expect(await resolveWin32Argv(['onlyps', 'a&b', '100%'], deps)).toEqual({ command: 'powershell.exe', args: [...PS, 'C:\\t\\onlyps.ps1', 'a&b', '100%'] })
    expect(await resolveWin32Argv(['C:\\s\\x.ps1', 'y'], deps)).toEqual({ command: 'powershell.exe', args: [...PS, 'C:\\s\\x.ps1', 'y'] })
  })

  it('a .cmd in a later directory beats a .ps1 in an earlier one (ps1 only when nothing runnable)', async () => {
    const { deps } = fs(['C:\\a', 'C:\\b'], ['C:\\a\\tool.ps1', 'C:\\b\\tool.cmd'])
    expect((await resolveWin32Argv(['tool'], deps)).args[1]).toBe('C:\\b\\tool.cmd')
  })

  it('extensionless only → spawned as-is; not found → logical name; empty/quoted PATH entries handled', async () => {
    const { deps } = fs(['', '"C:\\Program Files\\w"', 'C:\\x'], ['C:\\Program Files\\w\\weird', 'C:\\x\\q.exe'])
    expect(await resolveWin32Argv(['weird', 'a&b'], deps)).toEqual({ command: 'C:\\Program Files\\w\\weird', args: ['a&b'] })
    expect(await resolveWin32Argv(['nothere', 'a'], deps)).toEqual({ command: 'nothere', args: ['a'] })
    expect((await resolveWin32Argv(['q'], deps)).command).toBe('C:\\x\\q.exe')
  })

  it('explicit extension is looked up as named; relative path-like names are probed as-is', async () => {
    const { deps } = fs(['C:\\a', 'C:\\b'], ['C:\\b\\run.cmd', 'C:\\b\\run.exe', 'C:\\a\\only.cmd', 'tools\\x.exe'])
    expect(await resolveWin32Argv(['only.cmd', 'z'], deps)).toEqual({ command: CMD, args: ['/c', 'C:\\a\\only.cmd', 'z'] })
    expect(await resolveWin32Argv(['run.cmd'], deps)).toEqual({ command: 'C:\\b\\run.exe', args: [] }) // A5 same-folder .exe
    expect(await resolveWin32Argv(['tools\\x'], deps)).toEqual({ command: 'tools\\x.exe', args: [] })
  })

  it('absolute paths with a known extension: no PATH scan', async () => {
    const { deps, seen } = fs(['C:\\nodejs'], [])
    expect(await resolveWin32Argv(['C:\\a\\b.exe', 'x'], deps)).toEqual({ command: 'C:\\a\\b.exe', args: ['x'] })
    expect(seen).toEqual([])
    expect(await resolveWin32Argv(['C:/a/b.bat'], { path: '' })).toEqual({ command: 'cmd.exe', args: ['/c', 'C:/a/b.bat'] })
  })

  it('envPath: PATH key is case-insensitive; the last-set spelling wins', () => {
    expect(envPath({ Path: 'A' })).toBe('A')
    expect(envPath({ Path: 'A', PATH: 'B' })).toBe('B')
    expect(envPath({ HOME: 'x' })).toBe('')
  })
})

describe('resolveWin32Argv — where.exe compatibility (deprecated dep), same rule', () => {
  it('matches are grouped by directory in order; .exe > .cmd within a directory', async () => {
    const d = where({ npm: ['C:\\nodejs\\npm', 'C:\\nodejs\\npm.cmd', 'C:\\nodejs\\npm.ps1'], node: ['C:\\x\\node', 'C:\\nodejs\\node.exe'] })
    expect(await resolveWin32Argv(['npm', 'run', 'a b'], d)).toEqual({ command: CMD, args: ['/c', 'C:\\nodejs\\npm.cmd', 'run', 'a b'] })
    expect(await resolveWin32Argv(['node', '-v'], d)).toEqual({ command: 'C:\\nodejs\\node.exe', args: ['-v'] }) // no runnable in C:\x
  })

  it('an earlier directory .cmd beats a later .exe; a .ps1-only match runs via powershell -File', async () => {
    const d = where({ claude: ['C:\\npm\\claude', 'C:\\npm\\claude.cmd', 'C:\\Users\\u\\.local\\bin\\claude.exe'], onlyps: ['C:\\s\\onlyps', 'C:\\s\\onlyps.ps1'] })
    expect((await resolveWin32Argv(['claude'], d)).args).toEqual(['/c', 'C:\\npm\\claude.cmd'])
    expect(await resolveWin32Argv(['onlyps'], d)).toEqual({ command: 'powershell.exe', args: [...PS, 'C:\\s\\onlyps.ps1'] })
    expect(await resolveWin32Argv(['nothere', 'a'], where({}))).toEqual({ command: 'nothere', args: ['a'] })
  })
})

describe('A5: same-folder .exe before an absolute .cmd shim (D1 ②)', () => {
  it('absolute .cmd/.bat with a same-dir .exe → the .exe, no cmd wrap (and so no D1 rejection)', async () => {
    const seen: string[] = []
    const d = { exists: async (p: string) => (seen.push(p), p === 'C:\\npm\\claude.exe') }
    expect(await resolveWin32Argv(['C:\\npm\\claude.cmd', '--append-system-prompt', 'a & b | "c" %X%'], d)).toEqual({ command: 'C:\\npm\\claude.exe', args: ['--append-system-prompt', 'a & b | "c" %X%'] })
    expect(seen).toEqual(['C:\\npm\\claude.exe'])
    expect(await resolveWin32Argv(['C:/t/x.BAT', 'y'], { exists: async (p: string) => p === 'C:/t/x.exe' })).toEqual({ command: 'C:/t/x.exe', args: ['y'] })
  })

  it('absolute .cmd without a sibling .exe (or no exists dep) stays wrapped', async () => {
    expect(await resolveWin32Argv(['C:\\npm\\claude.cmd', 'x'], { exists: async () => false, comspec: 'cmd.exe' })).toEqual({ command: 'cmd.exe', args: ['/c', 'C:\\npm\\claude.cmd', 'x'] })
    expect(await resolveWin32Argv(['C:\\npm\\claude.cmd'], {})).toEqual({ command: 'cmd.exe', args: ['/c', 'C:\\npm\\claude.cmd'] })
  })
})

describe('paths with spaces (claude adapter win32 file mode: %TEMP% under a user name with a space)', () => {
  const f = 'C:\\Users\\Jane Doe\\AppData\\Local\\Temp\\ist-claude\\system prompt.md'
  const s = 'C:\\Users\\Jane Doe\\AppData\\Local\\Temp\\ist-claude\\settings.json'
  it('.exe direct spawn keeps each spaced path as ONE argument, unmodified', async () => {
    const { deps } = fs(['C:\\Users\\Jane Doe\\.local\\bin', 'C:\\npm'], ['C:\\npm\\claude.cmd', 'C:\\Users\\Jane Doe\\.local\\bin\\claude.exe'])
    expect(await resolveWin32Argv(['claude', '--system-prompt-file', f, '--settings', s], deps)).toEqual({ command: 'C:\\Users\\Jane Doe\\.local\\bin\\claude.exe', args: ['--system-prompt-file', f, '--settings', s] })
  })
  it('.cmd is not rejected for spaces and keeps each spaced path as ONE argument after /c <shim>', async () => {
    const { deps } = fs(['C:\\Users\\Jane Doe\\AppData\\Roaming\\npm'], ['C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\claude', 'C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\claude.cmd'])
    expect(await resolveWin32Argv(['claude', '--system-prompt-file', f, '--settings', s], deps)).toEqual({
      command: CMD,
      args: ['/c', 'C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\claude.cmd', '--system-prompt-file', f, '--settings', s],
    })
  })
})

describe('D1: cmd metacharacters in .cmd/.bat arguments are rejected (fail-closed, kept)', () => {
  const { deps: d } = fs(['C:\\npm'], ['C:\\npm\\claude', 'C:\\npm\\claude.cmd'])
  it.each([['&'], ['|'], ['<'], ['>'], ['^'], ['%'], ['!'], ['"'], ['\r'], ['\n']])('rejects %j', async (c) => {
    const err = await resolveWin32Argv(['claude', '--x', `a${c}b`], d).catch((e) => e)
    expect(err).toBeInstanceOf(InvalidOptionError)
    expect(err.code).toBe('InvalidOption')
    expect(err.keys).toEqual(['argv'])
    expect(err.message).toContain(`'${c === '\r' ? '\\r' : c === '\n' ? '\\n' : c}'`)
  })

  it('names every offending character once; plain args (spaces, quotes-free) pass', async () => {
    const err = await resolveWin32Argv(['claude', 'a & b', 'c&d|e'], d).catch((e) => e)
    expect(err).toBeInstanceOf(InvalidOptionError)
    expect(err.message).toContain("'&' '|'")
    expect(await resolveWin32Argv(['claude', '--version', 'a b', 'C:\\p\\f.txt', '-x=1'], d)).toEqual({ command: CMD, args: ['/c', 'C:\\npm\\claude.cmd', '--version', 'a b', 'C:\\p\\f.txt', '-x=1'] })
  })

  it('applies to absolute .cmd/.bat paths too; argv[0] itself is not checked', async () => {
    await expect(resolveWin32Argv(['C:\\a\\b.bat', '100%'], {})).rejects.toBeInstanceOf(InvalidOptionError)
    expect(await resolveWin32Argv(['C:\\a&b\\run.cmd', 'ok'], {})).toEqual({ command: 'cmd.exe', args: ['/c', 'C:\\a&b\\run.cmd', 'ok'] })
  })

  it('.exe, .ps1 and extensionless/unknown resolutions are never rejected', async () => {
    const { deps: d2 } = fs(['C:\\nodejs'], ['C:\\nodejs\\node.exe', 'C:\\nodejs\\p.ps1'])
    expect((await resolveWin32Argv(['node', '-e', 'a&&b|c>d^%!"'], d2)).command).toBe('C:\\nodejs\\node.exe')
    expect((await resolveWin32Argv(['p', 'a&b'], d2)).command).toBe('powershell.exe')
    expect((await resolveWin32Argv(['nothere', 'a&b'], d2)).command).toBe('nothere')
  })
})
