/**
 * Bridge from loggable-core (CommonJS) to @ist/session-surface (ESM-only).
 *
 * Same CJS→ESM technique as terminal-backend-bridge: a plain `import()` (tsc down-levels it to
 * `require()` of a synchronous ESM module on Node 22.12+; vitest/esbuild keeps it a native dynamic
 * import). Types come via a type-only `import type`.
 *
 * SESSION-SURFACE wiring is a SEPARATE axis from the terminal engine: it makes the session NAME
 * visible in the IDE terminal panel (VSCode tab). It is applied GUARDED + fire-and-forget so it can
 * NEVER affect session lifecycle or Linux behavior:
 *
 *   - No runtime CHANNEL is injected by default → `supportsFeature('live-update')` is false →
 *     `surfaceSetLabelSafe` returns WITHOUT doing anything (no VSCode command, no settings.json
 *     write). This guarantees ZERO side effects everywhere (Linux, Linux-inside-VSCode, win32) and
 *     keeps every existing loggable golden/test byte-identical.
 *   - When the owner later injects a channel (desktop extension OR web driver — both supported by
 *     the frozen ISessionSurface seam with no code change here), the SAME call site starts applying
 *     runtime labels. The provisioning (settings.json) path is intentionally NOT auto-triggered from
 *     the lifecycle — it remains an explicit opt-in to avoid surprise config writes.
 *   - Any error is swallowed: labeling must never break `isesh` session start/rename.
 */

import type { ISessionSurface, PickSurfaceOptions } from '@ist/session-surface'

/** Optional provider override (test seam / future channel injection). */
type SurfaceProvider = () => Promise<ISessionSurface>
let _provider: SurfaceProvider | undefined
let _cached: Promise<ISessionSurface> | undefined

/**
 * Test seam / channel-injection seam. Pass a provider to override how the surface is obtained
 * (e.g. inject a VSCode channel, or a spy in tests). Pass undefined to reset to the default router.
 */
export function __setSurfaceProvider(p: SurfaceProvider | undefined): void {
  _provider = p
  _cached = undefined
}

/** Lazily-obtained, cached session surface (default: pure environment router, no channel). */
export function getSessionSurface(opts?: PickSurfaceOptions): Promise<ISessionSurface> {
  if (_provider) return _provider()
  if (!_cached) {
    _cached = import('@ist/session-surface').then((mod) => mod.pickSessionSurface(opts))
  }
  return _cached
}

/**
 * Surface `label` as the IDE tab name for the session — GUARDED, fire-and-forget, non-fatal.
 *
 * Only acts when a live-update channel is present (`supportsFeature('live-update')`), so the
 * default channel-less wiring is a strict no-op. Returns a resolved promise always; callers use
 * `void surfaceSetLabelSafe(name)` and never await it in the lifecycle path.
 */
export async function surfaceSetLabelSafe(sessionName: string, label = sessionName): Promise<void> {
  try {
    const surface = await getSessionSurface()
    if (!surface.supportsFeature('set-label')) return
    // Gate on live-update: guarantees no settings.json provisioning writes from the lifecycle path.
    if (!surface.supportsFeature('live-update')) return
    await surface.setLabel(sessionName, label)
  } catch {
    // non-fatal: session-surface labeling must never break the session lifecycle.
  }
}

/**
 * Annotate session-list items with `ideSurfaced` when their name is currently shown on the IDE
 * surface — GUARDED, non-fatal, additive. No-op (leaves items untouched) when the surface can't
 * list (default channel-less wiring: `supportsFeature('list-surface')` is false → returns early,
 * so no settings.json read either).
 */
export async function annotateWithSurfaceLabels(
  items: Array<{ name: string; ideSurfaced?: boolean }>
): Promise<void> {
  try {
    const surface = await getSessionSurface()
    if (!surface.supportsFeature('list-surface')) return
    const entries = await surface.listSurface()
    const labels = new Set(entries.map((e) => e.label))
    for (const it of items) {
      if (labels.has(it.name)) it.ideSurfaced = true
    }
  } catch {
    // non-fatal
  }
}
