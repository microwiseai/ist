/**
 * VSCodeSurface — surface a session name in the VSCode integrated-terminal panel.
 *
 * The "correct method" (proven in terminal-labels-poc, architecture/labeling-findings.md, method A):
 *   RUNTIME  → `Terminal: Rename` → per-terminal `overrideName`. Nails all three columns:
 *              ① custom label ✅  ② appears in the tab LIST + listTerminals() ✅  ③ survives
 *              detach/reattach ✅. THE practical live path. (evidence: A/rename-0{1,2,3}-*.png)
 *   PROVISION→ `terminal.integrated.profiles.<platform>` key=label, written BEFORE start. Populates
 *              the profile picker list, but ⚠️ does NOT apply live under an already-running
 *              serve-web (loaded at server start) → provisioning-time only. (evidence:
 *              A/profile-0{1,2}-*.png caveat + this PoC's evidence/settings-profiles-applied.json)
 *
 * The surface auto-selects runtime when a live channel is present, else provision. No fallback to a
 * different IDE — unsupported operations throw SurfaceFeatureUnsupportedError.
 */

import {
  ISessionSurface,
  SessionSurfaceFeature,
  SetLabelOptions,
  SurfaceEntry,
  SurfaceFeatureUnsupportedError,
} from '../interface.js'
import { VSCodeDetection, detectVSCode } from '../detect.js'
import {
  VSCodeCommandChannel,
  SettingsStore,
  applyProfileLabel,
  listProfileLabels,
} from '../channel.js'

export interface VSCodeSurfaceOptions {
  /** Live channel (runtime rename). When present, runtime is the default method. */
  channel?: VSCodeCommandChannel
  /** Settings store (provisioning-time profiles). */
  settings?: SettingsStore
  platform?: NodeJS.Platform
  /** Precomputed detection (else detectVSCode() is run lazily). */
  detection?: VSCodeDetection
}

export class VSCodeSurface implements ISessionSurface {
  readonly type = 'vscode'
  readonly displayName = 'VS Code integrated terminal'

  private readonly channel?: VSCodeCommandChannel
  private readonly settings?: SettingsStore
  private readonly platform: NodeJS.Platform
  private _detection?: VSCodeDetection

  constructor(opts: VSCodeSurfaceOptions = {}) {
    this.channel = opts.channel
    this.settings = opts.settings
    this.platform = opts.platform ?? process.platform
    this._detection = opts.detection
  }

  private detection(): VSCodeDetection {
    return (this._detection ??= detectVSCode({ platform: this.platform }))
  }

  async isAvailable(): Promise<boolean> {
    return this.detection().isVSCode
  }

  supportsFeature(f: SessionSurfaceFeature): boolean {
    const det = this.detection()
    switch (f) {
      case 'set-label':
        // Settable if we have EITHER a live channel (runtime) or a settings store (provision).
        return !!this.channel || !!this.settings
      case 'list-surface':
        return !!this.channel || !!this.settings
      case 'live-update':
        // Only the runtime channel applies live, and only inside an integrated terminal.
        return !!this.channel && det.runningInIntegratedTerminal
      case 'survive-reattach':
        // overrideName persists across serve-web reload (proven ③); provisioning also persists.
        return !!this.channel || !!this.settings
      default:
        return false
    }
  }

  async setLabel(session: string, name: string, opts?: SetLabelOptions): Promise<void> {
    const method = opts?.method ?? (this.channel ? 'runtime' : 'provision')

    if (method === 'runtime') {
      if (!this.channel) {
        // Asked for runtime but no live channel — transparent, not a silent no-op.
        throw new SurfaceFeatureUnsupportedError('vscode', 'live-update')
      }
      // The proven A-rename operation → overrideName (session name shown on the tab).
      await this.channel.renameActiveTerminal(name)
      return
    }

    // provision
    if (!this.settings) {
      throw new SurfaceFeatureUnsupportedError('vscode', 'set-label')
    }
    const current = await this.settings.read()
    applyProfileLabel(current, name, { platform: this.platform })
    await this.settings.write(current)
  }

  async listSurface(): Promise<SurfaceEntry[]> {
    if (this.channel) {
      const terms = await this.channel.listTerminals()
      return terms.map((t) => ({ id: String(t.index), label: t.name, active: t.active }))
    }
    if (this.settings) {
      const current = await this.settings.read()
      return listProfileLabels(current, this.platform).map((label, i) => ({
        id: String(i),
        label,
      }))
    }
    throw new SurfaceFeatureUnsupportedError('vscode', 'list-surface')
  }
}
