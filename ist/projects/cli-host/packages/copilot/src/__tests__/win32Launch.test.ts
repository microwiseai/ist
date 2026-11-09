import { describe, it, expect } from 'vitest'
import { CopilotCliHost, findCopilotNpmLoaderWin32 } from '../index'

const APPDATA = 'C:\\Users\\u\\AppData\\Roaming'
const NPM = `${APPDATA}\\npm`
const LOADER = `${NPM}\\node_modules\\@github\\copilot\\npm-loader.js`
const NODE = 'C:\\Program Files\\nodejs\\node.exe'
const SHIM = 'C:\\Program Files\\Microsoft VS Code\\bin\\copilot-shim'

const mk = (env: NodeJS.ProcessEnv, existing: string[]) =>
  new CopilotCliHost({ platform: 'win32', env, nodePath: NODE, fileExists: (p) => existing.includes(p) })

describe('win32 launch: npm install run directly (no VS Code copilot-shim)', () => {
  it('buildArgs = [node, npm-loader.js, --session-id, id, ...extra]', () => {
    const h = mk({ APPDATA, PATH: `${SHIM};${NPM}` }, [LOADER, `${SHIM}\\copilot.exe`])
    expect(h.buildArgs({ sessionId: 's1', extraArgs: ['--allow-all-tools'] })).toEqual([
      NODE, LOADER, '--session-id', 's1', '--allow-all-tools'
    ])
  })

  it('npm_config_prefix wins over %APPDATA%\\npm', () => {
    const custom = 'D:\\npm-global\\node_modules\\@github\\copilot\\npm-loader.js'
    expect(findCopilotNpmLoaderWin32({ npm_config_prefix: 'D:\\npm-global', APPDATA }, (p) => [custom, LOADER].includes(p), NODE)).toBe(custom)
  })

  it('nvm-windows style: loader next to node.exe', () => {
    const nvmNode = 'C:\\nvm4w\\nodejs\\node.exe'
    const l = 'C:\\nvm4w\\nodejs\\node_modules\\@github\\copilot\\npm-loader.js'
    expect(findCopilotNpmLoaderWin32({}, (p) => p === l, nvmNode)).toBe(l)
  })

  it('PATH dirs are searched but the copilot-shim dir is skipped', () => {
    const shimLoader = `${SHIM}\\node_modules\\@github\\copilot\\npm-loader.js`
    const other = 'E:\\tools\\node_modules\\@github\\copilot\\npm-loader.js'
    expect(findCopilotNpmLoaderWin32({ PATH: `${SHIM};E:\\tools` }, (p) => [shimLoader, other].includes(p), NODE)).toBe(other)
    expect(findCopilotNpmLoaderWin32({ Path: SHIM }, (p) => p === shimLoader, NODE)).toBeUndefined()
  })

  it('falls back to bare copilot when no npm install is found', () => {
    expect(mk({ APPDATA, PATH: SHIM }, [`${SHIM}\\copilot.exe`]).buildArgs({ sessionId: 's' })).toEqual([
      'copilot', '--session-id', 's'
    ])
  })

  it('non-win32 never probes and keeps bare copilot', () => {
    const h = new CopilotCliHost({ platform: 'linux', fileExists: () => { throw new Error('probed') } })
    expect(h.buildArgs({ sessionId: 's' })).toEqual(['copilot', '--session-id', 's'])
  })

  it('buildCommand (shell string) is unchanged on win32', () => {
    expect(mk({ APPDATA }, [LOADER]).buildCommand({ sessionId: 's' })).toBe('copilot --session-id s')
  })
})
