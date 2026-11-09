/**
 * resolveWin32Command (C1 exception fix) — PATHEXT-independent, in-process PATH scan.
 * Runs on any OS: PATH/fs are injected (win32 path semantics via path.win32).
 */
import { describe, it, expect } from 'vitest'
import { resolveWin32Command } from './win32-command'

const NPM = 'C:\\Users\\u\\AppData\\Roaming\\npm'
const GIT = 'C:\\Program Files\\Git\\usr\\bin'
const BIN = 'C:\\tools\\bin'

function deps(files: string[], PATH: string, extra: Record<string, string> = {}) {
  const set = new Set(files.map((f) => f.toLowerCase()))
  return { env: { PATH, ...extra }, isFile: (p: string) => set.has(p.toLowerCase()) }
}

describe('resolveWin32Command', () => {
  it('prefers .cmd over an extensionless sh shim in the SAME dir (npm global)', () => {
    const d = deps([`${NPM}\\claude`, `${NPM}\\claude.cmd`, `${NPM}\\claude.ps1`], NPM)
    expect(resolveWin32Command('claude', d)).toEqual({ command: 'cmd.exe', prefixArgs: ['/c', `${NPM}\\claude.cmd`] })
  })

  it('prefers .cmd over an extensionless shim in an EARLIER PATH dir', () => {
    const d = deps([`${GIT}\\claude`, `${NPM}\\claude.cmd`], `${GIT};${NPM}`)
    expect(resolveWin32Command('claude', d).prefixArgs).toEqual(['/c', `${NPM}\\claude.cmd`])
  })

  it('is independent of PATHEXT (PATHEXT without .CMD still finds the .cmd)', () => {
    const d = deps([`${GIT}\\claude`, `${NPM}\\claude.cmd`], `${GIT};${NPM}`, { PATHEXT: '.COM;.EXE' })
    expect(resolveWin32Command('claude', d).prefixArgs).toEqual(['/c', `${NPM}\\claude.cmd`])
  })

  it('.exe runs direct and wins over .cmd in the same dir; PATH order wins across dirs', () => {
    expect(resolveWin32Command('codex', deps([`${BIN}\\codex.exe`, `${BIN}\\codex.cmd`], BIN))).toEqual({
      command: `${BIN}\\codex.exe`,
    })
    expect(resolveWin32Command('codex', deps([`${NPM}\\codex.cmd`, `${BIN}\\codex.exe`], `${NPM};${BIN}`))).toEqual({
      command: 'cmd.exe',
      prefixArgs: ['/c', `${NPM}\\codex.cmd`],
    })
  })

  it('uses ComSpec for batch shims when set', () => {
    const d = deps([`${NPM}\\claude.cmd`], NPM, { ComSpec: 'C:\\Windows\\System32\\cmd.exe' })
    expect(resolveWin32Command('claude', d).command).toBe('C:\\Windows\\System32\\cmd.exe')
  })

  it('.ps1-only → powershell -NoProfile -ExecutionPolicy Bypass -File (no cmd /c)', () => {
    const d = deps([`${GIT}\\gemini`, `${NPM}\\gemini.ps1`], `${GIT};${NPM}`)
    expect(resolveWin32Command('gemini', d)).toEqual({
      command: 'powershell.exe',
      prefixArgs: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', `${NPM}\\gemini.ps1`],
    })
  })

  it('absolute .ps1 / .cmd / .exe paths are wrapped by extension without lookup', () => {
    const none = deps([], '')
    expect(resolveWin32Command('C:\\x\\a.ps1', none).command).toBe('powershell.exe')
    expect(resolveWin32Command('C:\\x\\a.cmd', none).prefixArgs).toEqual(['/c', 'C:\\x\\a.cmd'])
    expect(resolveWin32Command('C:\\x\\a.exe', none)).toEqual({ command: 'C:\\x\\a.exe' })
  })

  it('extensionless-only → that path; not found → the logical name', () => {
    expect(resolveWin32Command('claude', deps([`${GIT}\\claude`], GIT))).toEqual({ command: `${GIT}\\claude` })
    expect(resolveWin32Command('claude', deps([], `${GIT};${NPM}`))).toEqual({ command: 'claude' })
  })

  it('reads Path when PATH is absent', () => {
    const d = { env: { Path: NPM }, isFile: (p: string) => p === `${NPM}\\claude.cmd` }
    expect(resolveWin32Command('claude', d).prefixArgs).toEqual(['/c', `${NPM}\\claude.cmd`])
  })
})
