import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  AgyCliHost,
  DEFAULT_AGY_SESSION_SETTINGS,
  agyWin32InstallPath,
  findAgyConversationsSince
} from '../index'

describe('session settings default (--settings altScreenMode never)', () => {
  const host = new AgyCliHost({ platform: 'linux' })

  it('default settings = altScreenMode never only (clearScrollbackOnResize untouched)', () => {
    expect(DEFAULT_AGY_SESSION_SETTINGS).toEqual({ altScreenMode: 'never' })
    expect('clearScrollbackOnResize' in DEFAULT_AGY_SESSION_SETTINGS).toBe(false)
  })

  it('buildArgs puts raw JSON right after the executable', () => {
    expect(host.buildArgs({ sessionId: 'abc', extraArgs: ['--sandbox'] })).toEqual([
      'agy', '--settings', '{"altScreenMode":"never"}', '--conversation', 'abc', '--sandbox'
    ])
  })

  it('buildCommand single-quotes the JSON for the shell', () => {
    expect(host.buildCommand({})).toBe(`agy --settings '{"altScreenMode":"never"}'`)
  })

  it('caller --settings in extraArgs wins (ours not added)', () => {
    expect(host.buildArgs({ extraArgs: ['--settings', '{"x":1}'] })).toEqual(['agy', '--settings', '{"x":1}'])
    expect(host.buildArgs({ extraArgs: ['--settings={"x":1}'] })).toEqual(['agy', '--settings={"x":1}'])
  })

  it('sessionSettings null disables; custom object is used', () => {
    expect(new AgyCliHost({ platform: 'linux', sessionSettings: null }).buildArgs({})).toEqual(['agy'])
    expect(new AgyCliHost({ platform: 'linux', sessionSettings: { altScreenMode: 'always' } }).buildArgs({}))
      .toEqual(['agy', '--settings', '{"altScreenMode":"always"}'])
  })

  it('module-level registered host (no options) carries the default', () => {
    expect(new AgyCliHost().buildArgs({})).toContain('--settings')
  })
})

describe('win32 executable resolution', () => {
  const LOCAL = 'C:\\Users\\u\\AppData\\Local'
  const INSTALLED = 'C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe'
  const mk = (env: NodeJS.ProcessEnv, existing: string[]) =>
    new AgyCliHost({ platform: 'win32', env, sessionSettings: null, fileExists: (p) => existing.includes(p) })

  it('install path helper', () => {
    expect(agyWin32InstallPath({ LOCALAPPDATA: LOCAL })).toBe(INSTALLED)
    expect(agyWin32InstallPath({})).toBeUndefined()
  })

  it('keeps bare agy when it resolves on PATH', () => {
    const h = mk({ PATH: 'C:\\bin;C:\\x', PATHEXT: '.EXE;.CMD', LOCALAPPDATA: LOCAL }, ['C:\\x\\agy.exe', INSTALLED])
    expect(h.buildArgs({})).toEqual(['agy'])
  })

  it('falls back to %LOCALAPPDATA%\\agy\\bin\\agy.exe when not on PATH', () => {
    const h = mk({ Path: 'C:\\bin', LOCALAPPDATA: LOCAL }, [INSTALLED])
    expect(h.buildArgs({ sessionId: 's' })).toEqual([INSTALLED, '--conversation', 's'])
  })

  it('bare agy when neither PATH nor install path has it', () => {
    expect(mk({ PATH: 'C:\\bin', LOCALAPPDATA: LOCAL }, []).buildArgs({})).toEqual(['agy'])
  })

  it('non-win32 never probes', () => {
    const h = new AgyCliHost({ platform: 'linux', sessionSettings: null, fileExists: () => { throw new Error('probed') } })
    expect(h.buildArgs({})).toEqual(['agy'])
  })

  it('buildCommand quotes a path with spaces', () => {
    const local = 'C:\\Users\\a b\\AppData\\Local'
    const inst = 'C:\\Users\\a b\\AppData\\Local\\agy\\bin\\agy.exe'
    expect(mk({ PATH: '', LOCALAPPDATA: local }, [inst]).buildCommand({})).toBe(`"${inst}"`)
  })
})

describe('findAgyConversationsSince', () => {
  it('returns ids of conversations/*.db created at/after since, newest first; [] when missing', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-conv-'))
    try {
      expect(findAgyConversationsSince(0, { dataDir: root })).toEqual([])
      const conv = path.join(root, 'conversations')
      fs.mkdirSync(conv)
      const since = Date.now() - 1000
      fs.writeFileSync(path.join(conv, 'old.db'), '')
      const past = new Date(since - 60_000)
      fs.utimesSync(path.join(conv, 'old.db'), past, past)
      fs.writeFileSync(path.join(conv, 'new-1.db'), '')
      fs.writeFileSync(path.join(conv, 'note.txt'), '')
      const ids = findAgyConversationsSince(since, { dataDir: root })
      expect(ids).toContain('new-1')
      expect(ids).not.toContain('note')
      // old.db: birthtime (when the fs reports it) is "now" → may be included; mtime-only fs excludes it.
      expect(ids.every((i) => i === 'new-1' || i === 'old')).toBe(true)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
