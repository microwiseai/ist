/**
 * VSCode environment detection — the router's reliability core.
 *
 * Two independent questions, deliberately kept separate because they enable DIFFERENT label
 * methods:
 *   runningInIntegratedTerminal — are we executing INSIDE a VSCode integrated terminal? (env
 *       signals). Enables the RUNTIME rename method (proven ①②③ in terminal-labels-poc A-rename).
 *   vscodeInstalled — is VSCode present on this machine at all? (settings.json on disk). Enables
 *       the PROVISIONING-TIME profiles method (write labels before serve-web/VSCode starts).
 *
 * Signal strength (empirically, VSCode ≥1.75):
 *   STRONG (integrated-terminal proof): TERM_PROGRAM=vscode, VSCODE_INJECTION, VSCODE_IPC_HOOK_CLI,
 *          VSCODE_GIT_IPC_HANDLE — set by the shell-integration bootstrap of an integrated terminal.
 *   WEAK   (may LEAK to child/detached processes): VSCODE_PID, VSCODE_NONCE, VSCODE_CWD, a
 *          VSCode-pathed GIT_ASKPASS. Present ⇒ "probably vscode-adjacent" but not conclusive.
 *   INSTALL-ONLY: a user settings.json exists ⇒ VSCode installed, but says nothing about the
 *          current terminal.
 *
 * Confidence:
 *   high   = any STRONG signal      → reliably inside an integrated terminal (runtime rename OK)
 *   medium = only WEAK signal(s)    → ambiguous (leaked env); provisioning safe, runtime risky
 *   low    = only settings.json     → installed, not the active terminal (provisioning only)
 *   none   = nothing                → not VSCode → NoopSurface
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type SurfaceConfidence = 'high' | 'medium' | 'low' | 'none'

export interface VSCodeDetection {
  /** True when ANY VSCode signal is present (env OR installed). Router → VSCodeSurface. */
  isVSCode: boolean
  confidence: SurfaceConfidence
  /** STRONG or WEAK env present → we are (probably) inside a VSCode integrated terminal. */
  runningInIntegratedTerminal: boolean
  /** A VSCode user settings.json exists on disk. */
  vscodeInstalled: boolean
  /** Per-signal breakdown (for diagnostics / false-positive analysis). */
  signals: Record<string, boolean>
  /** The settings.json path that was found (if any). */
  settingsPath?: string
}

export interface DetectOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  /** Injectable for tests. Default: fs.existsSync. */
  fileExists?: (p: string) => boolean
  /** Extra settings.json candidates to check first (e.g. serve-web server-data path). */
  settingsCandidates?: string[]
}

/** Cross-platform VSCode USER settings.json candidate paths (stable channel + serve-web). */
export function vscodeSettingsCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string[] {
  const home = env.HOME || homedir()
  const out: string[] = []
  // serve-web / remote server data dir (owner's winbox used C:\vscode\server-data\data\User).
  if (env.VSCODE_AGENT_FOLDER) out.push(join(env.VSCODE_AGENT_FOLDER, 'data', 'User', 'settings.json'))
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming')
    out.push(join(appData, 'Code', 'User', 'settings.json'))
    out.push(join(appData, 'Code - Insiders', 'User', 'settings.json'))
  } else if (platform === 'darwin') {
    out.push(join(home, 'Library', 'Application Support', 'Code', 'User', 'settings.json'))
    out.push(join(home, 'Library', 'Application Support', 'Code - Insiders', 'User', 'settings.json'))
  } else {
    const xdg = env.XDG_CONFIG_HOME || join(home, '.config')
    out.push(join(xdg, 'Code', 'User', 'settings.json'))
    out.push(join(xdg, 'Code - Insiders', 'User', 'settings.json'))
  }
  return out
}

export function detectVSCode(opts: DetectOptions = {}): VSCodeDetection {
  const env = opts.env ?? process.env
  const platform = opts.platform ?? process.platform
  const fileExists = opts.fileExists ?? existsSync

  const askpass = `${env.VSCODE_GIT_ASKPASS_MAIN ?? ''} ${env.GIT_ASKPASS ?? ''}`
  const signals: Record<string, boolean> = {
    term_program_vscode: env.TERM_PROGRAM === 'vscode',
    vscode_injection: !!env.VSCODE_INJECTION,
    vscode_ipc_hook_cli: !!env.VSCODE_IPC_HOOK_CLI,
    vscode_git_ipc_handle: !!env.VSCODE_GIT_IPC_HANDLE,
    vscode_pid: !!env.VSCODE_PID,
    vscode_nonce: !!env.VSCODE_NONCE,
    vscode_cwd: !!env.VSCODE_CWD,
    git_askpass_vscode: /vscode|[\\/]Code[\\/]/i.test(askpass),
  }

  const candidates = [...(opts.settingsCandidates ?? []), ...vscodeSettingsCandidates(env, platform)]
  const settingsPath = candidates.find((p) => {
    try {
      return fileExists(p)
    } catch {
      return false
    }
  })
  signals.settings_json = !!settingsPath

  const strong =
    signals.term_program_vscode ||
    signals.vscode_injection ||
    signals.vscode_ipc_hook_cli ||
    signals.vscode_git_ipc_handle
  const weak =
    signals.vscode_pid || signals.vscode_nonce || signals.vscode_cwd || signals.git_askpass_vscode

  let confidence: SurfaceConfidence
  if (strong) confidence = 'high'
  else if (weak) confidence = 'medium'
  else if (signals.settings_json) confidence = 'low'
  else confidence = 'none'

  return {
    isVSCode: confidence !== 'none',
    confidence,
    runningInIntegratedTerminal: strong || weak,
    vscodeInstalled: signals.settings_json || strong || weak,
    signals,
    settingsPath,
  }
}
