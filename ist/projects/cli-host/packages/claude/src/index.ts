import { CliHostRegistry } from '@ist/cli-host-core'
import { ClaudeCliHost } from './ClaudeCliHost'

// Self-register as the DEFAULT host for 'claude' (never overwrites — a legacy
// superset registered by @ist/adapters-claude always wins, in any import order).
CliHostRegistry.registerDefault(new ClaudeCliHost())

export { ClaudeCliHost, DEFAULT_SETTINGS_ENV } from './ClaudeCliHost'
export type { ClaudeCliHostOptions } from './ClaudeCliHost'
