/**
 * Extension SLOTS — unimplemented surfaces that prove the DIP admits more IDEs / UI models without
 * touching the interface or the existing surfaces. Each is `isAvailable()===false`, declares no
 * features, and throws SurfaceFeatureUnsupportedError on any op (transparent, no fallback). The
 * router does NOT auto-select these yet; they are constructed explicitly when their design lands.
 */

import {
  ISessionSurface,
  SessionSurfaceFeature,
  SurfaceEntry,
  SurfaceFeatureUnsupportedError,
} from '../interface.js'

/** Shared stub for an unimplemented surface slot. */
abstract class SlotSurface implements ISessionSurface {
  abstract readonly type: string
  abstract readonly displayName: string
  async isAvailable(): Promise<boolean> {
    return false
  }
  supportsFeature(_f: SessionSurfaceFeature): boolean {
    return false
  }
  async setLabel(_session: string, _name: string): Promise<void> {
    throw new SurfaceFeatureUnsupportedError(this.type, 'set-label')
  }
  async listSurface(): Promise<SurfaceEntry[]> {
    throw new SurfaceFeatureUnsupportedError(this.type, 'list-surface')
  }
}

/**
 * SeparateUISurface — the "separate-UI session navigator" (design: architecture/
 * poc-ui-session-navigator.md, branches ① remote-control UI / ② web terminal manager). The list
 * lives OUTSIDE any terminal, in its own lightweight UI, driven by the B3/F engine. ❄️ deferred —
 * slot only.
 */
export class SeparateUISurface extends SlotSurface {
  readonly type = 'separate-ui'
  readonly displayName = 'separate-UI session navigator (SLOT — deferred, not implemented)'
}

/**
 * Factory for a future IDE surface slot (JetBrains, Cursor's own APIs, Windows Terminal fragments,
 * …). Proves that adding an IDE = add a class + a detector branch, with ZERO interface change.
 */
export function makeIdeSlot(type: string, displayName: string): ISessionSurface {
  return new (class extends SlotSurface {
    readonly type = type
    readonly displayName = `${displayName} (SLOT — not implemented)`
  })()
}

/** Example concrete slot, referenced by docs/tests. */
export const JetBrainsSurface = (): ISessionSurface =>
  makeIdeSlot('jetbrains', 'JetBrains terminal tool-window')
