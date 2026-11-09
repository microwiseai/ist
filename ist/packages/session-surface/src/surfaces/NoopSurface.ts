/**
 * NoopSurface — the non-VSCode (or unknown-IDE) environment.
 *
 * Transparent unsupported, NO fallback (owner ruling). A mutating call (setLabel) throws loudly;
 * a query (listSurface) returns [] — an honest "there is no surface here", not a crash for callers
 * that merely enumerate. supportsFeature is uniformly false so callers can gate ahead of time.
 */

import {
  ISessionSurface,
  SessionSurfaceFeature,
  SurfaceEntry,
  SurfaceFeatureUnsupportedError,
} from '../interface.js'

export class NoopSurface implements ISessionSurface {
  readonly type = 'noop'
  readonly displayName = 'no session surface (non-VSCode environment)'

  async isAvailable(): Promise<boolean> {
    return false
  }

  supportsFeature(_f: SessionSurfaceFeature): boolean {
    return false
  }

  async setLabel(_session: string, _name: string): Promise<void> {
    throw new SurfaceFeatureUnsupportedError('noop', 'set-label')
  }

  async listSurface(): Promise<SurfaceEntry[]> {
    return []
  }
}
