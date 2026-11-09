/**
 * @ist/terminal-backend/v1 — the backend-neutral v1 interface (interface-v1). Consumers get a
 * backend from `createTerminalBackend({ require })` and never learn whether tmux or ConPTY is behind
 * it; tmux-only features live in `@ist/terminal-backend/tmux` (createTmuxExtensions).
 */
export * from './types.js'
export * from './errors.js'
export { createTerminalBackend, assertBackend, type CreateTerminalBackendOptions } from './factory.js'
export { CAPABILITY_PATHS, KEY_NAMES, NAME_RE, hasCapability } from './validate.js'
export { PACKAGE_VERSION } from './version.js'
export { stripAnsi } from '../ansi.js'
