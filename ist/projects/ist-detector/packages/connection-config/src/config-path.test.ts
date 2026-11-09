/**
 * ~/.ist/config.json path resolution must NOT depend on process.env.HOME
 * (unset on Windows → path became cwd-relative → the config was never found).
 * It must follow os.homedir() (USERPROFILE on Windows).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const originalEnv = { ...process.env }
const realTmp = os.tmpdir()

let fakeHome: string

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  const homedir = () => fakeHome
  return { ...actual, homedir, default: { ...actual, homedir } }
})

describe('config path (Windows: HOME unset, USERPROFILE only)', () => {
  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.HOME
    delete process.env.IST_MODE
    delete process.env.DETECTION_SERVER
    fakeHome = fs.mkdtempSync(path.join(realTmp, 'cc-winhome-'))
    process.env.USERPROFILE = fakeHome
    vi.resetModules()
  })

  afterEach(() => {
    process.env = originalEnv
    fs.rmSync(fakeHome, { recursive: true, force: true })
  })

  it('getUserConfigPath() is under os.homedir(), not cwd', async () => {
    const { getUserConfigPath } = await import('./config-loader.js')
    const p = getUserConfigPath()
    expect(p).toBe(path.join(fakeHome, '.ist', 'config.json'))
    expect(path.isAbsolute(p)).toBe(true)
  })

  it('reads mode from <homedir>/.ist/config.json when HOME is unset', async () => {
    fs.mkdirSync(path.join(fakeHome, '.ist'), { recursive: true })
    fs.writeFileSync(path.join(fakeHome, '.ist', 'config.json'), JSON.stringify({ mode: 'production' }))
    const { getProvider, resetProvider } = await import('./config-loader.js')
    resetProvider()
    expect(getProvider().getMode()).toBe('production')
  })

  it('config.json without mode → the production default (owner decision 2026-11-07)', async () => {
    fs.mkdirSync(path.join(fakeHome, '.ist'), { recursive: true })
    fs.writeFileSync(path.join(fakeHome, '.ist', 'config.json'), JSON.stringify({ mirrors: [] }))
    const { getProvider, resetProvider } = await import('./config-loader.js')
    resetProvider()
    expect(getProvider().getMode()).toBe('production')
  })

  it('reads a non-default mode from <homedir> when HOME is unset (proves the file is found)', async () => {
    fs.mkdirSync(path.join(fakeHome, '.ist'), { recursive: true })
    fs.writeFileSync(path.join(fakeHome, '.ist', 'config.json'), JSON.stringify({ mode: 'staging' }))
    const { getProvider, resetProvider } = await import('./config-loader.js')
    resetProvider()
    expect(getProvider().getMode()).toBe('staging')
  })

  it('saveConfig creates ~/.ist recursively and writes atomically (no tmp left)', async () => {
    const { saveConfig, getUserConfigPath, getProvider, resetProvider } = await import('./config-loader.js')
    saveConfig({ mode: 'production' })
    const p = getUserConfigPath()
    expect(JSON.parse(fs.readFileSync(p, 'utf-8'))).toEqual({ mode: 'production' })
    expect(fs.readdirSync(path.dirname(p)).filter(f => f.endsWith('.tmp'))).toEqual([])
    // merge semantics preserved
    saveConfig({ mirrors: ['staging'] })
    expect(JSON.parse(fs.readFileSync(p, 'utf-8'))).toEqual({ mode: 'production', mirrors: ['staging'] })
    resetProvider()
    expect(getProvider().getMode()).toBe('production')
  })
})
