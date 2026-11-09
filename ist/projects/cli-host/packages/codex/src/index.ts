import { CliHostRegistry } from '@ist/cli-host-core'
import { CodexCliHost } from './CodexCliHost'

// Self-register as the DEFAULT host for 'codex' (never overwrites — a legacy
// superset registered by @ist/adapters-codex always wins, in any import order).
CliHostRegistry.registerDefault(new CodexCliHost())

export { CodexCliHost }
