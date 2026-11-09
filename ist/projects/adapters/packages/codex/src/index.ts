// MUST come first: @ist/cli-host-codex self-registers its plain host with
// registerDefault (never overwrites), then we replace it with the legacy superset.
import '@ist/cli-host-codex'
import { AdapterRegistry } from '@ist/adapters-core'
import { CodexAdapter } from './CodexAdapter'

// Auto-register on import (explicit register → legacy superset wins in any import order)
AdapterRegistry.register(new CodexAdapter())

export { CodexAdapter }
