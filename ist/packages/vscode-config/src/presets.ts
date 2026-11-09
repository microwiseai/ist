import {
  ensureVSCodeUserSetting,
  ensureVSCodeUserSettingIfAbsent,
  type IfAbsentResult,
  type InjectOptions,
  type InjectResult,
} from './inject.js'
import {
  detectVSCodeTargetsAsync,
  type DetectAsyncOptions,
  type SettingsTarget,
  type VSCodeDetection,
} from './detect.js'

/**
 * Setting key that drives the VSCode integrated-terminal tab title from the
 * OSC sequence (title escape) the terminal emits.
 */
export const TERMINAL_TABS_TITLE_KEY = 'terminal.integrated.tabs.title'

/** Value that makes the tab title follow the emitted OSC-0/2 sequence title. */
export const TERMINAL_TABS_TITLE_SEQUENCE = '${sequence}'

/**
 * Convenience preset for our concrete use case: make the integrated-terminal
 * tab show the session name we emit via OSC, instead of the process name ("node").
 *
 * Basis — VERIFIED 2026-07-28 on a real pty (mac-poc): isesh already emits the
 * OSC-0 title, so this single setting (`${sequence}`) is sufficient — no isesh code
 * change and no tmux `set-titles` needed. Real isesh 0.3.62 `start` rendered the tab
 * title `❈STAGE2-PROOF`. Evidence:
 * experimental/win-dev/packages/vscode-web-driver/captures/ (see architecture/design.md).
 *
 * Idempotent — a no-op if the setting already equals `${sequence}`.
 */
export function ensureTerminalTabsTitleSequence(opts?: InjectOptions): Promise<InjectResult> {
  return ensureVSCodeUserSetting(
    TERMINAL_TABS_TITLE_KEY,
    TERMINAL_TABS_TITLE_SEQUENCE,
    opts,
  )
}

export interface TabTitleTargetResult extends IfAbsentResult {
  target: SettingsTarget
}

export interface AutoTabTitleResult {
  detection: VSCodeDetection
  results: TabTitleTargetResult[]
}

export interface AutoTabTitleOptions extends DetectAsyncOptions {
  /** Override detection entirely (tests / callers that already know the target). */
  detection?: VSCodeDetection
}

/**
 * D17 policy for "VS Code terminal tab shows `node`": if this process runs in a
 * VS Code integrated terminal, insert `terminal.integrated.tabs.title = ${sequence}`
 * into the settings file(s) that control that terminal — ONLY when the key is
 * absent. A user-set value is never overwritten (`kept-user-value`), an existing
 * `${sequence}` is a silent no-op (`unchanged`). Never throws.
 */
export async function ensureTerminalTabTitleForCurrentVSCode(
  opts: AutoTabTitleOptions = {},
): Promise<AutoTabTitleResult> {
  let detection: VSCodeDetection
  try {
    detection = opts.detection ?? (await detectVSCodeTargetsAsync(opts))
  } catch (err) {
    detection = {
      inVSCode: false,
      targets: [],
      notes: [`detection failed: ${err instanceof Error ? err.message : String(err)}`],
      signals: [],
    }
  }
  const results: TabTitleTargetResult[] = []
  for (const target of detection.targets) {
    try {
      const r = await ensureVSCodeUserSettingIfAbsent(TERMINAL_TABS_TITLE_KEY, TERMINAL_TABS_TITLE_SEQUENCE, {
        settingsPath: target.path,
      })
      results.push({ ...r, target })
    } catch (err) {
      results.push({
        status: 'error',
        path: target.path,
        before: undefined,
        after: undefined,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        target,
      })
    }
  }
  return { detection, results }
}
