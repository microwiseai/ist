// Types - re-exported from @ist/detection-types (SSOT)
export type {
  PrimaryStatus,
  HealthState,
  DetectionReason,
  DetectionResult,
  StatusPattern,
  IStatusPatternProvider,
  StatusChangeEvent,
  StatusChangeListener,
  SessionStatus  // Alias for DetectionResult
} from './types.js'

// Extended types (this package)
export type {
  IExtendedPatternProvider,
  DetectorOptions,
  IStatusDetector
} from './types.js'

// Base classes
export { BaseDetector } from './BaseDetector.js'
