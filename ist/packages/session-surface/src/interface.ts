/**
 * ISessionSurface — the "session-name SURFACE" DIP.
 *
 * A SEPARATE axis from `ITerminalBackend` (@ist/terminal-backend). The engine DIP answers
 * "how do I create/capture/send-keys to a session"; this DIP answers "how do I make a session's
 * NAME visible in the IDE's terminal panel / tab list". The two are orthogonal:
 *
 *   ITerminalBackend  : tmux | conpty            (chosen by OS)
 *   ISessionSurface   : vscode | noop | …        (chosen by IDE ENVIRONMENT)
 *
 * Owner ruling (state `decision-session-surface-dip`): surfacing a session name in the IDE panel
 * is IDE-specific and CANNOT be generalized into the engine — so it gets its own DIP with an
 * environment-detection router (`pickSessionSurface`). No fallback chain: a non-VSCode environment
 * gets NoopSurface (transparent unsupported), never a silent guess.
 *
 * Mirrors the terminal-backend conventions on purpose (same `supportsFeature`/`isAvailable`/
 * explicit-Unsupported-error shape) so the two DIPs feel like one system.
 */

export type SessionSurfaceFeature =
  /** Set a chosen label on a session's terminal surface (tab/panel entry). */
  | 'set-label'
  /** Enumerate the labeled surfaces the IDE currently shows. */
  | 'list-surface'
  /** Labels apply at RUNTIME (vs provisioning-time only, before the IDE/server starts). */
  | 'live-update'
  /** Labels persist across detach → reattach (page reload / reconnect). */
  | 'survive-reattach'

/** One entry in the IDE's session/terminal surface list. */
export interface SurfaceEntry {
  /** Surface-local id (e.g. VSCode terminal tab index as a string). */
  id: string
  /** The visible label on the surface. */
  label: string
  /** The isesh session this entry maps to, if known. */
  sessionName?: string
  /** True if this is the active/focused entry. */
  active?: boolean
}

/**
 * How to apply the label:
 *   'runtime'   → mutate the live IDE (proven: VSCode `Terminal: Rename` → overrideName).
 *   'provision' → write IDE config consumed at startup (VSCode `terminal.integrated.profiles`).
 * Omitted → the surface picks its best available method (runtime if a live channel exists).
 */
export type SurfaceLabelMethod = 'runtime' | 'provision'

export interface SetLabelOptions {
  method?: SurfaceLabelMethod
}

/**
 * Thrown when an unsupported surface feature is invoked — TRANSPARENT gap, never a silent no-op
 * (same contract as terminal-backend's TerminalFeatureUnsupportedError).
 */
export class SurfaceFeatureUnsupportedError extends Error {
  constructor(
    public readonly surface: string,
    public readonly feature: SessionSurfaceFeature
  ) {
    super(`[${surface}] session-surface feature not supported: ${feature}`)
    this.name = 'SurfaceFeatureUnsupportedError'
  }
}

/** The DIP contract. VSCodeSurface / NoopSurface / (future) SeparateUISurface implement this. */
export interface ISessionSurface {
  /** Stable discriminator: 'vscode' | 'noop' | 'separate-ui' | <future ide>. */
  readonly type: string
  readonly displayName: string

  /** Whether this surface can operate in the current environment. */
  isAvailable(): Promise<boolean>

  /** STATIC capability declaration (not a fallback trigger). */
  supportsFeature(f: SessionSurfaceFeature): boolean

  /** Surface `name` as the label for `session`. Throws SurfaceFeatureUnsupportedError if unable. */
  setLabel(session: string, name: string, opts?: SetLabelOptions): Promise<void>

  /** List the labels the IDE surface currently shows (empty when there is no surface). */
  listSurface(): Promise<SurfaceEntry[]>
}
