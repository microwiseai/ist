import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parse } from 'jsonc-parser'
import { ensureVSCodeUserSettingIfAbsent } from '../src/inject.js'
import { ensureTerminalTabTitleForCurrentVSCode, TERMINAL_TABS_TITLE_KEY } from '../src/presets.js'

const KEY = 'terminal.integrated.tabs.title'
const SEQ = '${sequence}'

let dir: string
let settingsPath: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vscode-config-ifabsent-'))
  settingsPath = join(dir, 'User', 'settings.json')
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function seed(text: string) {
  await mkdir(dirname(settingsPath), { recursive: true })
  await writeFile(settingsPath, text, 'utf8')
}

describe('ensureVSCodeUserSettingIfAbsent', () => {
  it('inserts when the file is missing (creates dirs)', async () => {
    const r = await ensureVSCodeUserSettingIfAbsent(KEY, SEQ, { settingsPath })
    expect(r).toMatchObject({ status: 'inserted', ok: true, after: SEQ })
    expect(JSON.parse(await readFile(settingsPath, 'utf8'))).toEqual({ [KEY]: SEQ })
  })

  it('inserts when key absent, preserving comments and trailing commas', async () => {
    const original = '{\n  // my font\n  "editor.fontSize": 14,\n}\n'
    await seed(original)
    const r = await ensureVSCodeUserSettingIfAbsent(KEY, SEQ, { settingsPath })
    expect(r.status).toBe('inserted')
    const text = await readFile(settingsPath, 'utf8')
    expect(text).toContain('// my font')
    expect(parse(text)).toEqual({ 'editor.fontSize': 14, [KEY]: SEQ })
  })

  it('unchanged (no write) when already ${sequence}', async () => {
    const original = `{ /* keep */ "${KEY}": "${SEQ}" }`
    await seed(original)
    const m0 = (await stat(settingsPath)).mtimeMs
    await new Promise((r) => setTimeout(r, 15))
    const r = await ensureVSCodeUserSettingIfAbsent(KEY, SEQ, { settingsPath })
    expect(r.status).toBe('unchanged')
    expect(await readFile(settingsPath, 'utf8')).toBe(original)
    expect((await stat(settingsPath)).mtimeMs).toBe(m0)
  })

  it('kept-user-value: never overwrites a different user value', async () => {
    const original = `{\n  "${KEY}": "\${process}"\n}\n`
    await seed(original)
    const r = await ensureVSCodeUserSettingIfAbsent(KEY, SEQ, { settingsPath })
    expect(r).toMatchObject({ status: 'kept-user-value', ok: true, before: '${process}', after: '${process}' })
    expect(await readFile(settingsPath, 'utf8')).toBe(original)
  })

  it('error on malformed file, file intact', async () => {
    const original = '{ "a": 1 "b": 2 }'
    await seed(original)
    const r = await ensureVSCodeUserSettingIfAbsent(KEY, SEQ, { settingsPath })
    expect(r.status).toBe('error')
    expect(r.ok).toBe(false)
    expect(await readFile(settingsPath, 'utf8')).toBe(original)
  })

  it('treats empty file as {}', async () => {
    await seed('   \n')
    const r = await ensureVSCodeUserSettingIfAbsent(KEY, SEQ, { settingsPath })
    expect(r.status).toBe('inserted')
    expect(JSON.parse(await readFile(settingsPath, 'utf8'))).toEqual({ [KEY]: SEQ })
  })
})

describe('ensureTerminalTabTitleForCurrentVSCode', () => {
  it('does nothing outside VS Code', async () => {
    const r = await ensureTerminalTabTitleForCurrentVSCode({ env: { TERM_PROGRAM: 'tmux' }, platform: 'linux', home: dir })
    expect(r.detection.inVSCode).toBe(false)
    expect(r.results).toEqual([])
  })

  it('desktop linux: inserts into <home>/.config/Code/User/settings.json', async () => {
    const r = await ensureTerminalTabTitleForCurrentVSCode({ env: { TERM_PROGRAM: 'vscode' }, platform: 'linux', home: dir })
    expect(r.results).toHaveLength(1)
    expect(r.results[0]!.status).toBe('inserted')
    const p = join(dir, '.config', 'Code', 'User', 'settings.json')
    expect(r.results[0]!.path).toBe(p)
    expect(JSON.parse(await readFile(p, 'utf8'))[TERMINAL_TABS_TITLE_KEY]).toBe(SEQ)
  })

  it('WSL: writes server Machine settings, not ~/.config', async () => {
    const r = await ensureTerminalTabTitleForCurrentVSCode({
      env: { TERM_PROGRAM: 'vscode', WSL_DISTRO_NAME: 'Ubuntu' },
      platform: 'linux',
      home: dir,
    })
    expect(r.results[0]!.path).toBe(join(dir, '.vscode-server', 'data', 'Machine', 'settings.json'))
    expect(r.results[0]!.status).toBe('inserted')
    await expect(stat(join(dir, '.config'))).rejects.toThrow()
  })

  it('second run is silent (unchanged)', async () => {
    const opts = { env: { TERM_PROGRAM: 'vscode' }, platform: 'linux' as const, home: dir }
    await ensureTerminalTabTitleForCurrentVSCode(opts)
    const r = await ensureTerminalTabTitleForCurrentVSCode(opts)
    expect(r.results[0]!.status).toBe('unchanged')
  })

  it('never throws on an unwritable target', async () => {
    await writeFile(join(dir, 'blocker'), 'x')
    const r = await ensureTerminalTabTitleForCurrentVSCode({
      detection: {
        inVSCode: true,
        host: 'desktop',
        variant: 'code',
        notes: [],
        signals: [],
        targets: [
          { kind: 'desktop-user', scope: 'User', variant: 'code', path: join(dir, 'blocker', 'User', 'settings.json'), requiresRestart: false },
        ],
      },
    })
    expect(r.results[0]!.status).toBe('error')
  })
})
