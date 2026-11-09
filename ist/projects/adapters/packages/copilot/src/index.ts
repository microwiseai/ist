// MUST come first: @ist/cli-host-copilot self-registers a DEFAULT host
// (registerDefault). The legacy superset below then replaces it via register().
import '@ist/cli-host-copilot'
import { AdapterRegistry } from '@ist/adapters-core'
import { CopilotAdapter } from './CopilotAdapter'

// Auto-register on import (legacy superset wins over the cli-host default)
AdapterRegistry.register(new CopilotAdapter())

export { CopilotAdapter }
