// MUST come first: @ist/cli-host-claude self-registers its plain host with
// registerDefault (never overwrites), then we replace it with the legacy superset.
import '@ist/cli-host-claude'
import { AdapterRegistry } from '@ist/adapters-core'
import { ClaudeAdapter } from './ClaudeAdapter'

// Auto-register on import (explicit register → legacy superset wins in any import order)
AdapterRegistry.register(new ClaudeAdapter())

export { ClaudeAdapter }
