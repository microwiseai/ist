/**
 * EVIDENCE generator (locally observable — no winbox needed).
 *
 * Produces two text artifacts in ./evidence proving the parts that DON'T need a live VSCode:
 *   1. settings-profiles-applied.json — VSCodeSurface provisioning path writes real profile
 *      labels into a settings.json and reads them back (the A-profile "correct method" shape).
 *   2. detection-report.json — detectVSCode() outcomes across representative environments.
 *
 * The RUNTIME rename path (Terminal: Rename → overrideName) needs a live web-VSCode (winbox) and is
 * evidenced by the sibling terminal-labels-poc screenshots (architecture/evidence/A/rename-0{1,2,3}
 * -*.png) — cited from README/architecture, not regenerated here.
 */
import { describe, it, expect } from 'vitest'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { JsonFileSettingsStore, VSCodeSurface, detectVSCode } from '../src/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const EVID = join(here, '..', 'evidence')

describe('evidence artifacts', () => {
  it('provisioning: write session labels as profiles → read back (settings-profiles-applied.json)', async () => {
    mkdirSync(EVID, { recursive: true })
    const settingsPath = join(EVID, 'settings-profiles-applied.json')
    // start from a realistic pre-existing settings.json (must be preserved / merged, not clobbered)
    writeFileSync(settingsPath, JSON.stringify({ 'editor.fontSize': 14 }, null, 2) + '\n')

    const store = new JsonFileSettingsStore(settingsPath)
    const surface = new VSCodeSurface({
      settings: store,
      platform: 'win32',
      detection: { isVSCode: true, confidence: 'low', runningInIntegratedTerminal: false, vscodeInstalled: true, signals: {} },
    })

    for (const name of ['isesh-claude-main', 'isesh-worker-a', 'isesh-worker-b']) {
      await surface.setLabel(name.replace('isesh-', ''), name, { method: 'provision' })
    }

    const onDisk = JSON.parse(readFileSync(settingsPath, 'utf-8'))
    // pre-existing key preserved
    expect(onDisk['editor.fontSize']).toBe(14)
    const profiles = onDisk['terminal.integrated.profiles.windows']
    expect(Object.keys(profiles)).toEqual(['isesh-claude-main', 'isesh-worker-a', 'isesh-worker-b'])

    const listed = (await surface.listSurface()).map((e) => e.label)
    expect(listed).toEqual(['isesh-claude-main', 'isesh-worker-a', 'isesh-worker-b'])
  })

  it('detection: sweep representative environments → detection-report.json', () => {
    mkdirSync(EVID, { recursive: true })
    const cases: Array<{ name: string; env: NodeJS.ProcessEnv; platform: NodeJS.Platform; fileExists?: boolean }> = [
      { name: 'vscode-integrated-terminal', env: { TERM_PROGRAM: 'vscode', VSCODE_IPC_HOOK_CLI: '/tmp/x', VSCODE_INJECTION: '1' }, platform: 'linux' },
      { name: 'leaked-vscode-pid-in-xterm', env: { TERM_PROGRAM: 'xterm-256color', VSCODE_PID: '999' }, platform: 'linux' },
      { name: 'env-stripped-but-installed', env: {}, platform: 'linux', fileExists: true },
      { name: 'plain-macos-terminal', env: { TERM_PROGRAM: 'Apple_Terminal' }, platform: 'darwin' },
    ]
    const report = cases.map((c) => ({
      case: c.name,
      ...detectVSCode({ env: c.env, platform: c.platform, fileExists: () => !!c.fileExists }),
    }))
    writeFileSync(join(EVID, 'detection-report.json'), JSON.stringify(report, null, 2) + '\n')

    const byName = Object.fromEntries(report.map((r) => [r.case, r.confidence]))
    expect(byName).toEqual({
      'vscode-integrated-terminal': 'high',
      'leaked-vscode-pid-in-xterm': 'medium',
      'env-stripped-but-installed': 'low',
      'plain-macos-terminal': 'none',
    })
  })
})
