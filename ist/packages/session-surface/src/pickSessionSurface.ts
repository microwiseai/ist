/**
 * pickSessionSurface — the environment-detection router (analogue of pickBackend, different axis).
 *
 * PURE detection switch, NO fallback chain:
 *   VSCode detected (any signal)  → VSCodeSurface (runtime channel if injected, else provisioning)
 *   otherwise                     → NoopSurface   (transparent unsupported)
 *
 * SeparateUISurface / future-IDE slots are NOT auto-routed here — they are opt-in until their design
 * lands (poc-ui-session-navigator.md). Detection is injectable so wiring/tests stay deterministic.
 */

import { ISessionSurface } from './interface.js'
import { detectVSCode, VSCodeDetection } from './detect.js'
import { VSCodeSurface } from './surfaces/VSCodeSurface.js'
import { NoopSurface } from './surfaces/NoopSurface.js'
import { VSCodeCommandChannel, SettingsStore } from './channel.js'

export interface PickSurfaceOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  /** Precomputed detection (skips detectVSCode). */
  detection?: VSCodeDetection
  /** Live channel forwarded to VSCodeSurface when VSCode is selected. */
  channel?: VSCodeCommandChannel
  /** Settings store forwarded to VSCodeSurface when VSCode is selected. */
  settings?: SettingsStore
}

export function pickSessionSurface(opts: PickSurfaceOptions = {}): ISessionSurface {
  const detection =
    opts.detection ?? detectVSCode({ env: opts.env, platform: opts.platform })

  if (detection.isVSCode) {
    return new VSCodeSurface({
      detection,
      platform: opts.platform,
      channel: opts.channel,
      settings: opts.settings,
    })
  }
  return new NoopSurface()
}
