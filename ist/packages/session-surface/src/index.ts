/**
 * @ist/session-surface-poc — public entry point.
 *
 * ISessionSurface DIP PoC: environment detection + VSCodeSurface (runtime rename / provisioning
 * profiles) + NoopSurface + extension slots + pickSessionSurface router.
 */

export type {
  ISessionSurface,
  SessionSurfaceFeature,
  SurfaceEntry,
  SetLabelOptions,
  SurfaceLabelMethod,
} from './interface.js'
export { SurfaceFeatureUnsupportedError } from './interface.js'

export { detectVSCode, vscodeSettingsCandidates } from './detect.js'
export type { VSCodeDetection, SurfaceConfidence, DetectOptions } from './detect.js'

export type { VSCodeCommandChannel, SettingsStore } from './channel.js'
export {
  JsonFileSettingsStore,
  MemorySettingsStore,
  applyProfileLabel,
  listProfileLabels,
} from './channel.js'

export { VSCodeSurface, type VSCodeSurfaceOptions } from './surfaces/VSCodeSurface.js'
export { NoopSurface } from './surfaces/NoopSurface.js'
export { SeparateUISurface, makeIdeSlot, JetBrainsSurface } from './surfaces/slots.js'

export { pickSessionSurface, type PickSurfaceOptions } from './pickSessionSurface.js'
