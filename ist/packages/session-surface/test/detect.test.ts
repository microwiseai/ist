/**
 * Environment-detection matrix — the router's reliability, incl. false-positive / false-negative
 * cases. All deterministic (env + fileExists injected; no real VSCode needed).
 */
import { describe, it, expect } from 'vitest'
import { detectVSCode } from '../src/detect.js'

const noFile = () => false
const yesFile = () => true

describe('detectVSCode — confidence tiers', () => {
  it('HIGH: TERM_PROGRAM=vscode + VSCODE_IPC (real integrated terminal)', () => {
    const d = detectVSCode({
      env: { TERM_PROGRAM: 'vscode', VSCODE_IPC_HOOK_CLI: '/tmp/x.sock', VSCODE_INJECTION: '1' },
      platform: 'linux',
      fileExists: noFile,
    })
    expect(d.confidence).toBe('high')
    expect(d.isVSCode).toBe(true)
    expect(d.runningInIntegratedTerminal).toBe(true)
  })

  it('HIGH: TERM_PROGRAM=vscode alone is a strong signal', () => {
    const d = detectVSCode({ env: { TERM_PROGRAM: 'vscode' }, platform: 'linux', fileExists: noFile })
    expect(d.confidence).toBe('high')
  })

  it('MEDIUM (false-positive guard): only WEAK leaked env (VSCODE_PID) → ambiguous, not none', () => {
    // A child/detached process can inherit VSCODE_PID from a VSCode parent without being an
    // integrated terminal. We must NOT treat this as a reliable integrated-terminal signal.
    const d = detectVSCode({ env: { TERM_PROGRAM: 'xterm-256color', VSCODE_PID: '4321' }, platform: 'linux', fileExists: noFile })
    expect(d.confidence).toBe('medium')
    expect(d.isVSCode).toBe(true)
    expect(d.runningInIntegratedTerminal).toBe(true) // weak env present, but caller should prefer 'provision'
  })

  it('MEDIUM: VSCode-pathed GIT_ASKPASS only', () => {
    const d = detectVSCode({
      env: { GIT_ASKPASS: '/usr/share/code/resources/app/extensions/git/dist/askpass.sh' },
      platform: 'linux',
      fileExists: noFile,
    })
    expect(d.confidence).toBe('medium')
    expect(d.signals.git_askpass_vscode).toBe(true)
  })

  it('LOW (false-negative case): env stripped (sudo/ssh) but settings.json exists → installed only', () => {
    // Running inside VSCode but the shell integration env was stripped (e.g. `sudo -i`, a nested
    // ssh). We can still PROVISION via settings.json, but runtime rename is not reliably reachable.
    const d = detectVSCode({ env: {}, platform: 'linux', fileExists: yesFile })
    expect(d.confidence).toBe('low')
    expect(d.isVSCode).toBe(true)
    expect(d.runningInIntegratedTerminal).toBe(false)
    expect(d.vscodeInstalled).toBe(true)
  })

  it('NONE: clean shell, no signals → not VSCode', () => {
    const d = detectVSCode({ env: { TERM_PROGRAM: 'Apple_Terminal', SHELL: '/bin/zsh' }, platform: 'darwin', fileExists: noFile })
    expect(d.confidence).toBe('none')
    expect(d.isVSCode).toBe(false)
  })

  it('records settingsPath when a candidate exists', () => {
    const d = detectVSCode({
      env: { HOME: '/home/u' },
      platform: 'linux',
      fileExists: (p) => p === '/home/u/.config/Code/User/settings.json',
    })
    expect(d.settingsPath).toBe('/home/u/.config/Code/User/settings.json')
    expect(d.signals.settings_json).toBe(true)
  })

  it('honors an explicit serve-web VSCODE_AGENT_FOLDER settings candidate', () => {
    const d = detectVSCode({
      env: { VSCODE_AGENT_FOLDER: '/srv/vscode/server-data' },
      platform: 'win32',
      fileExists: (p) => p === '/srv/vscode/server-data/data/User/settings.json',
    })
    expect(d.settingsPath).toBe('/srv/vscode/server-data/data/User/settings.json')
  })
})
