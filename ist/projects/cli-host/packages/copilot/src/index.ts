import { CliHostRegistry } from '@ist/cli-host-core'
import { CopilotCliHost, findCopilotNpmLoaderWin32 } from './CopilotCliHost'
export type { CopilotCliHostOptions } from './CopilotCliHost'

// Self-register as the DEFAULT host for 'copilot' (never overwrites an explicit
// registration, e.g. the legacy @ist/adapters-copilot superset).
CliHostRegistry.registerDefault(new CopilotCliHost())

export { CopilotCliHost, findCopilotNpmLoaderWin32 }
