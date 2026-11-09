/**
 * v1 factory (interface-v1 §1.7): an OS switch — win32 → ConPtyCore, otherwise TmuxCore — that
 * declares the caller's needs at creation. The ConPTY backend connects and runs the daemon `hello`
 * FIRST, so a missing capability fails here, before the first session/input op (R-CAP).
 */
import { CapabilityUnsupportedError, InvalidOptionError } from './errors.js'
import { INTERFACE_VERSION, type CapabilityPath, type TerminalBackend } from './types.js'
import { checkKeys, type KeyTable } from './validate.js'
import { TmuxCore, TMUX_CORE_KEYS, type TmuxCoreOptions } from './tmux/TmuxCore.js'
import { ConPtyCore, CONPTY_CORE_KEYS, type ConPtyCoreOptions } from './conpty/ConPtyCore.js'

export interface CreateTerminalBackendOptions {
  /** Capabilities the caller needs; any missing (or unknown) → CapabilityUnsupportedError. */
  require?: readonly CapabilityPath[]
  /** Options for the tmux backend (validated on every platform). */
  tmux?: TmuxCoreOptions
  /** Options for the ConPTY backend (validated on every platform). */
  conpty?: ConPtyCoreOptions
  /** Testing only: force a platform. Default process.platform. */
  platform?: NodeJS.Platform
}

const KEYS: KeyTable<CreateTerminalBackendOptions> = { require: true, tmux: true, conpty: true, platform: true }

function checkRequire(where: string, caps: unknown): readonly CapabilityPath[] {
  if (caps === undefined) return []
  if (!Array.isArray(caps) || !caps.every((c) => typeof c === 'string')) throw new InvalidOptionError('factory', where, ['require'], 'must be an array of capability paths —')
  return caps as CapabilityPath[]
}

export async function createTerminalBackend(options: CreateTerminalBackendOptions = {}): Promise<TerminalBackend> {
  checkKeys('factory', 'createTerminalBackend', options, KEYS)
  // R-CAP: a typo in the OTHER platform's bag must not pass silently here.
  checkKeys('tmux', 'createTerminalBackend.tmux', options.tmux, TMUX_CORE_KEYS)
  checkKeys('conpty', 'createTerminalBackend.conpty', options.conpty, CONPTY_CORE_KEYS)
  const caps = checkRequire('createTerminalBackend', options.require)
  const platform = options.platform ?? process.platform
  if (platform === 'win32') {
    const b = new ConPtyCore(options.conpty)
    try {
      await b.connect()
      b.requireCapabilities(caps)
    } catch (e) {
      await b.dispose()
      throw e
    }
    return b
  }
  const b = new TmuxCore(options.tmux)
  b.requireCapabilities(caps)
  return b
}

/**
 * Guard for a backend obtained elsewhere (possibly an older install): not v1 (no
 * requireCapabilities / interfaceVersion < 1) → CapabilityUnsupportedError; otherwise
 * `requireCapabilities(caps)`.
 */
export function assertBackend(backend: unknown, caps: readonly CapabilityPath[] = []): asserts backend is TerminalBackend {
  checkRequire('assertBackend', caps)
  const b = backend as Partial<TerminalBackend> | null | undefined
  const v = b && typeof b === 'object' ? (b as { interfaceVersion?: unknown }).interfaceVersion : undefined
  if (!b || typeof b !== 'object' || typeof v !== 'number' || v < INTERFACE_VERSION || typeof b.requireCapabilities !== 'function') {
    throw new CapabilityUnsupportedError(
      String((b as { type?: unknown } | null | undefined)?.type ?? 'unknown'),
      [`interfaceVersion>=${INTERFACE_VERSION}`, ...caps],
      String((b as { version?: unknown } | null | undefined)?.version ?? 'pre-v1'),
    )
  }
  b.requireCapabilities(caps)
}
