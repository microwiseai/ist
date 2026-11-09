/**
 * session-surface wiring contract — guarded, fire-and-forget, non-fatal.
 *
 * Proves the loggable ↔ @ist/session-surface bridge behavior WITHOUT a live IDE:
 *   1. default (no channel) → strict no-op (setLabel never called) → Linux/non-VSCode unaffected.
 *   2. with a live-update-capable surface → setLabel called with the session name.
 *   3. a throwing surface → swallowed (session lifecycle never breaks).
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import type { ISessionSurface, SessionSurfaceFeature } from '@ist/session-surface'
import { surfaceSetLabelSafe, __setSurfaceProvider } from './session-surface-bridge'

function fakeSurface(opts: {
  features: SessionSurfaceFeature[]
  setLabel?: (s: string, n: string) => Promise<void>
}): ISessionSurface {
  return {
    type: 'fake',
    displayName: 'fake',
    async isAvailable() {
      return true
    },
    supportsFeature(f) {
      return opts.features.includes(f)
    },
    setLabel: opts.setLabel ?? (async () => {}),
    async listSurface() {
      return []
    },
  }
}

afterEach(() => __setSurfaceProvider(undefined))

describe('surfaceSetLabelSafe', () => {
  it('no-op when the surface lacks live-update (default channel-less wiring)', async () => {
    const setLabel = vi.fn(async () => {})
    // set-label supported but NOT live-update → must NOT write anything (no provisioning from lifecycle)
    __setSurfaceProvider(async () => fakeSurface({ features: ['set-label'], setLabel }))
    await surfaceSetLabelSafe('demo')
    expect(setLabel).not.toHaveBeenCalled()
  })

  it('applies the label when a live-update channel is present', async () => {
    const setLabel = vi.fn(async () => {})
    __setSurfaceProvider(async () =>
      fakeSurface({ features: ['set-label', 'live-update'], setLabel })
    )
    await surfaceSetLabelSafe('demo')
    expect(setLabel).toHaveBeenCalledWith('demo', 'demo')
  })

  it('is non-fatal when the surface throws', async () => {
    __setSurfaceProvider(async () =>
      fakeSurface({
        features: ['set-label', 'live-update'],
        setLabel: async () => {
          throw new Error('boom')
        },
      })
    )
    // must resolve, not reject
    await expect(surfaceSetLabelSafe('demo')).resolves.toBeUndefined()
  })

  it('is non-fatal when the provider itself throws', async () => {
    __setSurfaceProvider(async () => {
      throw new Error('provider down')
    })
    await expect(surfaceSetLabelSafe('demo')).resolves.toBeUndefined()
  })

  it('default provider (no override) resolves to a no-op in a non-VSCode test env', async () => {
    // No provider set → pickSessionSurface() with no VSCode env → NoopSurface → no throw.
    await expect(surfaceSetLabelSafe('demo')).resolves.toBeUndefined()
  })
})
