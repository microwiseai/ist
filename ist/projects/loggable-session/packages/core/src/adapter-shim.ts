/**
 * Adapter access — thin wrapper around @ist/adapters-core
 * Loads all adapter packages on import (side-effect registration).
 */
import { AdapterRegistry } from '@ist/adapters-core'
import type { IAICliAdapter as CoreIAICliAdapter, DisplayConfig, BuildCommandOptions } from '@ist/adapters-core'

/**
 * The adapter contract as loggable-core uses it: the @ist/adapters-core interface plus two
 * OPTIONAL launch-file hooks (C8, core 0.10.0-beta.1 — see launch-files.ts). `id` is the value
 * passed to buildArgs() as `sessionId`; sync or async.
 */
export interface IAICliAdapter extends CoreIAICliAdapter {
  /** Create the files this launch needs. Called after buildArgs(), right before createSession. */
  ensureLaunchFiles?(id: string): void | Promise<void>
  /** Remove those files. Called after the session has ended (never right after spawn). */
  releaseTempFiles?(id: string): void | Promise<void>
}

// Side-effect imports: each registers itself into @ist/adapters-core
try { require('@ist/adapters-codex') } catch {}
try { require('@ist/adapters-gemini') } catch {}
try { require('@ist/adapters-claude') } catch {}
try { require('@ist/adapters-cursor') } catch {}
try { require('@ist/adapters-agy') } catch {}
try { require('@ist/adapters-copilot') } catch {}
try { require('@ist/adapters-aider') } catch {}

// Debug-only diagnostics: after side-effect registration, log a one-shot
// summary of the shared adapter registry store to stderr. Gated behind
// IST_ADAPTER_DEBUG / DEBUG so default (non-debug) behavior is unchanged
// (no output). Best-effort: never throws, tolerates older cores lacking
// diagnostics().
if (process.env.IST_ADAPTER_DEBUG || process.env.DEBUG) {
  try {
    const diag = (AdapterRegistry as unknown as {
      diagnostics?: () => {
        registeredTypes: string[]
        singletonActive: boolean
        instances: unknown[]
        duplicatesDetected: unknown[]
      }
    }).diagnostics?.()
    if (diag) {
      console.error(
        `[adapter-shim] registry diagnostics: ` +
        `registeredTypes=[${diag.registeredTypes.join(', ')}]; ` +
        `singletonActive=${diag.singletonActive}; ` +
        `instances=${diag.instances.length}; ` +
        `duplicatesDetected=${diag.duplicatesDetected.length > 0}`
      )
    }
  } catch {
    // diagnostics unavailable (older core) — stay silent
  }
}

export { AdapterRegistry }
export type { DisplayConfig, BuildCommandOptions }
