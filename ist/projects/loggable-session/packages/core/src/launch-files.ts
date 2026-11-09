/**
 * Adapter launch files (C8, core 0.10.0-beta.1 — adapter-mgr request, comp-mgr approved).
 *
 * An adapter may need files on disk for a launch (e.g. a Windows adapter that moves a long
 * system prompt out of argv into a file) and may need to remove them once the session is over.
 * Both hooks are OPTIONAL; an adapter without them behaves exactly as before.
 *
 *   ensureLaunchFiles?(id) — after buildArgs(), right before the backend createSession.
 *                            A failure is a launch failure: releaseTempFiles?(id) runs, then the
 *                            launch rejects (no session is created).
 *   releaseTempFiles?(id)  — after the session has ENDED: stop() after the kill, and the paths
 *                            that find the session gone (attach returned + session gone, stale
 *                            cleanup). Never right after spawn (the CLI may still read the files).
 *
 * `id` is the same value passed to buildArgs() as `sessionId`. Both hooks may be sync or async.
 */

import type { IAICliAdapter } from './adapter-shim'

type LaunchFileHooks = Pick<IAICliAdapter, 'ensureLaunchFiles' | 'releaseTempFiles'>

/** Run the adapter's ensureLaunchFiles. On failure: release, then throw a launch error. */
export async function ensureAdapterLaunchFiles(adapter: LaunchFileHooks | null | undefined, id: string): Promise<void> {
  if (typeof adapter?.ensureLaunchFiles !== 'function') return
  try {
    await adapter.ensureLaunchFiles(id)
  } catch (err) {
    await releaseAdapterTempFiles(adapter, id)
    const e = new Error(
      `Launch failed: the adapter could not prepare its launch files (${err instanceof Error ? err.message : String(err)})`,
    )
    ;(e as Error & { cause?: unknown }).cause = err
    throw e
  }
}

/** Run the adapter's releaseTempFiles. Best-effort cleanup: a failure is logged, never thrown. */
export async function releaseAdapterTempFiles(adapter: LaunchFileHooks | null | undefined, id: string | undefined): Promise<void> {
  if (!id || typeof adapter?.releaseTempFiles !== 'function') return
  try {
    await adapter.releaseTempFiles(id)
  } catch (err) {
    console.warn(`⚠️  Adapter could not release its temporary launch files: ${err instanceof Error ? err.message : String(err)}`)
  }
}
