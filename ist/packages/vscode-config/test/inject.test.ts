import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'jsonc-parser'
import {
  ensureVSCodeUserSetting,
  ensureVSCodeUserSettings,
} from '../src/inject.js'
import { ensureTerminalTabsTitleSequence } from '../src/presets.js'

let dir: string
let settingsPath: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vscode-config-'))
  settingsPath = join(dir, 'nested', 'User', 'settings.json')
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('ensureVSCodeUserSetting — creation', () => {
  it('creates file + parent dirs when missing', async () => {
    const res = await ensureVSCodeUserSetting('editor.fontSize', 14, { settingsPath })
    expect(res.ok).toBe(true)
    expect(res.changed).toBe(true)
    expect(res.before).toBeUndefined()
    expect(res.after).toBe(14)
    expect(res.path).toBe(settingsPath)

    const parsed = parse(await readFile(settingsPath, 'utf8'))
    expect(parsed['editor.fontSize']).toBe(14)
  })

  it('fails without partial write when create:false and file missing', async () => {
    const res = await ensureVSCodeUserSetting('a.b', 1, { settingsPath, create: false })
    expect(res.ok).toBe(false)
    expect(res.changed).toBe(false)
    expect(res.error).toMatch(/create=false/)
    await expect(stat(settingsPath)).rejects.toThrow()
  })
})

describe('ensureVSCodeUserSetting — idempotency', () => {
  it('is a no-op (no write) when value already equals', async () => {
    await writeFile(join(dir, 'settings.json'), '{\n  "editor.fontSize": 14\n}\n')
    const p = join(dir, 'settings.json')
    const before = await stat(p)
    // ensure mtime resolution gap
    await new Promise((r) => setTimeout(r, 10))

    const res = await ensureVSCodeUserSetting('editor.fontSize', 14, { settingsPath: p })
    expect(res.ok).toBe(true)
    expect(res.changed).toBe(false)
    expect(res.before).toBe(14)
    expect(res.after).toBe(14)

    const after = await stat(p)
    expect(after.mtimeMs).toBe(before.mtimeMs) // file untouched
  })

  it('running twice yields changed then unchanged', async () => {
    const first = await ensureVSCodeUserSetting('a.b', 'x', { settingsPath })
    expect(first.changed).toBe(true)
    const second = await ensureVSCodeUserSetting('a.b', 'x', { settingsPath })
    expect(second.changed).toBe(false)
    expect(second.before).toBe('x')
  })
})

describe('ensureVSCodeUserSetting — update', () => {
  it('updates when key exists with different value', async () => {
    await ensureVSCodeUserSetting('editor.fontSize', 12, { settingsPath })
    const res = await ensureVSCodeUserSetting('editor.fontSize', 16, { settingsPath })
    expect(res.changed).toBe(true)
    expect(res.before).toBe(12)
    expect(res.after).toBe(16)
    const parsed = parse(await readFile(settingsPath, 'utf8'))
    expect(parsed['editor.fontSize']).toBe(16)
  })

  it('keeps dotted keys FLAT (not nested)', async () => {
    await ensureVSCodeUserSetting('terminal.integrated.tabs.title', '${sequence}', { settingsPath })
    const raw = await readFile(settingsPath, 'utf8')
    expect(raw).toContain('"terminal.integrated.tabs.title"')
    const parsed = parse(raw) as Record<string, unknown>
    expect(parsed['terminal.integrated.tabs.title']).toBe('${sequence}')
    // must NOT have created a nested { terminal: { integrated: ... } }
    expect(parsed.terminal).toBeUndefined()
  })
})

describe('ensureVSCodeUserSetting — JSONC preservation', () => {
  it('preserves comments and trailing commas', async () => {
    const original = [
      '{',
      '  // user comment',
      '  "editor.fontSize": 12, // inline',
      '  /* block */',
      '  "editor.tabSize": 4,', // trailing comma
      '}',
      '',
    ].join('\n')
    const p = join(dir, 'settings.json')
    await writeFile(p, original, 'utf8')

    const res = await ensureVSCodeUserSetting('editor.wordWrap', 'on', { settingsPath: p })
    expect(res.ok).toBe(true)
    expect(res.changed).toBe(true)

    const updated = await readFile(p, 'utf8')
    expect(updated).toContain('// user comment')
    expect(updated).toContain('// inline')
    expect(updated).toContain('/* block */')

    const parsed = parse(updated) as Record<string, unknown>
    expect(parsed['editor.fontSize']).toBe(12)
    expect(parsed['editor.tabSize']).toBe(4)
    expect(parsed['editor.wordWrap']).toBe('on')
  })

  it('idempotent no-op still preserves comments untouched', async () => {
    const original = '{\n  // keep me\n  "a.b": 1,\n}\n'
    const p = join(dir, 'settings.json')
    await writeFile(p, original, 'utf8')
    const res = await ensureVSCodeUserSetting('a.b', 1, { settingsPath: p })
    expect(res.changed).toBe(false)
    expect(await readFile(p, 'utf8')).toBe(original)
  })
})

describe('ensureVSCodeUserSetting — corrupted JSON', () => {
  it('fails with no partial write and leaves file intact', async () => {
    const broken = '{ "a.b": 1, "oops" }' // missing colon/value
    const p = join(dir, 'settings.json')
    await writeFile(p, broken, 'utf8')

    const res = await ensureVSCodeUserSetting('c.d', 2, { settingsPath: p })
    expect(res.ok).toBe(false)
    expect(res.changed).toBe(false)
    expect(res.error).toMatch(/Malformed/)
    expect(await readFile(p, 'utf8')).toBe(broken) // untouched
  })

  it('fails when root is a non-object', async () => {
    const p = join(dir, 'settings.json')
    await writeFile(p, '[1, 2, 3]', 'utf8')
    const res = await ensureVSCodeUserSetting('c.d', 2, { settingsPath: p })
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/not a JSON object/)
  })
})

describe('ensureVSCodeUserSettings — multi-key', () => {
  it('applies mixed new/changed/same keys and reports before/after maps', async () => {
    const p = join(dir, 'settings.json')
    await writeFile(p, '{\n  "keep.same": true,\n  "change.me": 1\n}\n', 'utf8')

    const res = await ensureVSCodeUserSettings(
      { 'keep.same': true, 'change.me': 2, 'brand.new': 'hi' },
      { settingsPath: p },
    )
    expect(res.ok).toBe(true)
    expect(res.changed).toBe(true)
    expect(res.before).toEqual({ 'keep.same': true, 'change.me': 1, 'brand.new': undefined })
    expect(res.after).toEqual({ 'keep.same': true, 'change.me': 2, 'brand.new': 'hi' })

    const parsed = parse(await readFile(p, 'utf8')) as Record<string, unknown>
    expect(parsed['change.me']).toBe(2)
    expect(parsed['brand.new']).toBe('hi')
  })

  it('no-op when all keys already match', async () => {
    const p = join(dir, 'settings.json')
    await writeFile(p, '{\n  "a": 1,\n  "b": 2\n}\n', 'utf8')
    const res = await ensureVSCodeUserSettings({ a: 1, b: 2 }, { settingsPath: p })
    expect(res.changed).toBe(false)
  })

  it('supports object values with deep equality', async () => {
    const p = join(dir, 'settings.json')
    const val = { one: 1, two: [2, 3] }
    const first = await ensureVSCodeUserSettings({ 'obj.key': val }, { settingsPath: p })
    expect(first.changed).toBe(true)
    const second = await ensureVSCodeUserSettings({ 'obj.key': { one: 1, two: [2, 3] } }, {
      settingsPath: p,
    })
    expect(second.changed).toBe(false)
  })
})

describe('preset — ensureTerminalTabsTitleSequence', () => {
  it('injects terminal.integrated.tabs.title = ${sequence}', async () => {
    const p = join(dir, 'settings.json')
    const res = await ensureTerminalTabsTitleSequence({ settingsPath: p })
    expect(res.ok).toBe(true)
    expect(res.changed).toBe(true)
    expect(res.after).toBe('${sequence}')
    const parsed = parse(await readFile(p, 'utf8')) as Record<string, unknown>
    expect(parsed['terminal.integrated.tabs.title']).toBe('${sequence}')

    // second run is idempotent
    const again = await ensureTerminalTabsTitleSequence({ settingsPath: p })
    expect(again.changed).toBe(false)
  })
})
