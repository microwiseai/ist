/**
 * @ist/sesh-core
 * Core types and utilities for @ist/sesh ecosystem
 */

// Types
export type {
  SessionConfig,
  SettableConfigField,
  PromptScope,
  PromptConfig,
  CliType,
  Result,
  ResultOk,
  ResultErr,
} from './types';

// Runtime SSOT constants
export { SETTABLE_CONFIG_FIELDS } from './types';

// Session identity (env / tmux)
export { getCurrentSessionIdAsync, getCurrentProfile } from './identity';

// Paths
export {
  IST_BASE,
  PATHS,
  getIstDir,
  getSessionsDir,
  getSessionPath,
  getPromptsDir,
  getGlobalPromptsDir,
  getProfilePromptsDir,
  getSessionPromptsDir,
  getPromptPath,
  getLogsDir,
  getSessionLogsDir,
  getSessionConfigPath,
} from './paths';

// Result utilities
export {
  ok,
  err,
  isOk,
  isErr,
  unwrap,
  unwrapOr,
  map,
  mapErr,
  andThen,
  fromPromise,
  tryCatch,
} from './result';
